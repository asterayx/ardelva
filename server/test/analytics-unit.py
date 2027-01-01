import json
import zipfile
import sqlite3
import sys
import subprocess
import os
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'selfhost' / 'analytics'))
from stage import stage
from query import execute
from verify import check


class Tables(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / 't.csv'
        self.path.write_text('Name,Price,Flag,Secret\na,2.02,true,1\na,2.02,false,2\n,1.00,true,3\nb,3.40,true,4\n')
        self.manifest = dict(source='Test', license='CC0', count=4, columns=[
            dict(id='s', name='Name', type='string', nullable=True),
            dict(id='p', name='Price', type='decimal', scale=2),
            dict(id='f', name='Flag', type='boolean'),
            dict(id='h', name='Secret', type='integer', access='hidden'),
        ])
        self.revision = self.publish()

    def publish(self):
        return stage(self.root, 'org', 'space', self.manifest, self.path)

    def query(self, **query):
        return execute(self.root, dict(org='org', space='space', revision=self.revision,
                                       admin=False, query=query))

    def test_paging(self):
        for desc in (True, False):
            for key in ('s', 'p', 'f'):
                params = dict(sorts=[dict(column=key, desc=desc)], limit=1)
                seen = []
                for i in range(4):
                    r = self.query(**params)
                    seen.append(r['rows'][0]['rowId'])
                    params.update(cursor=r.get('cursor'), offset=i+1)
                self.assertEqual(sorted(seen), ['1', '2', '3', '4'])
        cursor = self.query(limit=1)['cursor']
        with self.assertRaises(ValueError):
            self.query(limit=1, cursor=cursor, offset=1, search='b')

    def test_workbook_order_and_implicit_cells(self):
        self.path = self.root / 'source.xlsx'
        order = [10, 2, 1, 4, 3, 5, 6, 7, 8, 9]
        with zipfile.ZipFile(self.path, 'w') as z:
            z.writestr('xl/workbook.xml', '<workbook xmlns="sheet" xmlns:r="relationships"><sheets>' +
                       ''.join(f'<sheet r:id="r{i}"/>' for i in order) + '</sheets></workbook>')
            z.writestr('xl/_rels/workbook.xml.rels', '<Relationships>' + ''.join(
                f'<Relationship Id="r{i}" Type="r/worksheet" Target="worksheets/sheet{i}.xml"/>'
                for i in sorted(order)) + '</Relationships>')
            for i in sorted(order):
                z.writestr(f'xl/worksheets/sheet{i}.xml',
                           '<worksheet xmlns="sheet"><sheetData><row>' + ''.join(
                               f'<c t="inlineStr"><is><t>{f["name"]}</t></is></c>'
                               for f in self.manifest['columns']) +
                           f'</row><row><c r="B2"><v>{i}</v></c><c><v>1</v></c><c><v>0</v></c>'
                           '<extLst/></row></sheetData></worksheet>')
        self.manifest['count'] = len(order)
        self.revision = self.publish()
        rows = self.query()['rows']
        self.assertEqual([r['p'] for r in rows], [f'{n}.00' for n in order])
        self.assertTrue(all(r['s'] is None and r['f'] for r in rows))
        jump = self.query(offset=6, limit=2)
        self.assertEqual(jump['offset'], 6)
        self.assertEqual(self.query(offset=8, limit=2, cursor=jump['cursor'])['rows'], rows[8:])

    def test_average_order(self):
        # Negative, NULL and adjacent results that are equal as doubles.
        self.path.write_text('Name,Price,Flag,Secret\na,900719925474099.20,true,1\n'
                             'b,900719925474099.21,true,1\nc,-7,true,1\nc,3,true,1\nd,,true,1\n')
        self.manifest['columns'][1]['nullable'] = True
        self.manifest['count'] = 5
        self.revision = self.publish()
        rows = self.query(kind='aggregate', groupBy=[dict(columnId='s')],
                          metrics=[dict(id='v', fn='avg', columnId='p')],
                          sorts=[dict(column='v', desc=True)])['rows']
        self.assertEqual([r['s'] for r in rows], ['b', 'a', 'c', 'd'])
        self.assertEqual(rows[2]['v_ratio'], ['-4.00', '2'])
        self.assertIsNone(rows[3]['v'])

    def test_exact(self):
        r = self.query(kind='aggregate', metrics=[dict(fn=fn, id=fn, columnId='p')
                       for fn in ['sum', 'avg', 'count_distinct', 'min', 'max']])
        self.assertEqual(r['rows'][0], dict(sum='8.44', avg='2.110000000000', avg_ratio=['8.44', '4'],
                                            min='1.00', max='3.40', count_distinct='3'))
        self.assertEqual(self.query(filterGroups=[dict(match='any', filters=[
            dict(column='s', op='in', value=['b']),dict(column='s', op='empty')])])['matched'],2)
        self.assertEqual(self.query(filters=[dict(column='s', op='eq', value="' OR 1 --")])['matched'],0)

    def test_denied(self):
        for query in [dict(columns=['h']), dict(filters=[dict(column='h',op='empty')]),
                      dict(sorts=[dict(column='s;delete')]),dict(sql='select 1'),dict(limit=101)]:
            with self.assertRaises((ValueError,KeyError)):
                self.query(**query)
        with self.assertRaises(sqlite3.OperationalError):
            execute(self.root, dict(org='foreign', space='space', revision=self.revision,admin=True,query={}))

    def test_safe_integers_and_overflow(self):
        self.path.write_text('Name,Price,Flag,Secret\na,9007199254740993.01,true,1\n'
                             'b,92233720368547758.07,false,2\n')
        self.manifest['count'] = 2
        self.revision = self.publish()
        self.assertEqual(self.query()['rows'][0]['p'], '9007199254740993.01')
        with self.assertRaises(ValueError):
            self.query(filters=[dict(column='p', op='eq', value=9007199254740992)])
        self.assertEqual(self.query(filters=[dict(column='p', op='eq', value='9007199254740993.01')])['matched'],1)
        with self.assertRaisesRegex(sqlite3.OperationalError, 'overflow'):
            self.query(kind='aggregate', metrics=[dict(id='total', fn='sum', columnId='p')])

    def test_original_access(self):
        self.manifest['columns'].extend([
            dict(id='hiddenCopy', name='Private raw value', type='string', original='p', access='hidden'),
            dict(id='hiddenSource', name='Private source', type='string', original='h'),
        ])
        self.revision = self.publish()
        self.assertEqual(self.revision, self.publish())
        self.assertEqual([f['id'] for f in self.query()['columns']], ['s', 'p', 'f'])

    def test_import(self):
        self.assertEqual(self.publish(), self.revision)
        self.manifest['rowAccess'] = 'own'
        with self.assertRaises(ValueError):
            self.publish()
        del self.manifest['rowAccess']
        for value in ['0.001','92233720368547758.09']:
            self.path.write_text('Name,Price,Flag,Secret\na,'+value+',true,1\n')
            with self.assertRaises(ValueError):
                self.publish()
        self.assertEqual(len(list(self.root.rglob('*.sqlite'))),1)
        self.assertEqual(self.query()['total'],4)

    def test_restore(self):
        directory = self.root/'v3/do/example-Org'
        directory.mkdir(parents=True)
        db = sqlite3.connect(directory/'org.sqlite')
        db.executescript("create table kv(key,value); insert into kv values('id','org');"
                         "create table space_items(space,kind,extra);")
        db.execute("insert into space_items values('space','table',?)",
                   (json.dumps(dict(analyticalRevision=self.revision)),))
        db.commit()
        db.close()
        self.assertEqual(check(self.root),1)
        # Exercise the original shell backup and rollback on a stopped fixture.
        with tempfile.TemporaryDirectory() as folder:
            temp = Path(folder)
            service = temp/'systemctl'
            service.write_text('#!/bin/sh\nexit 3\n')
            service.chmod(0o700)
            (temp/'ardelva.env').write_text('MASTER_KEY=fixture\nANALYTICAL_TABLES=on\n')
            import shutil
            shutil.copytree(self.root, temp/'state')
            env = dict(os.environ, DATA_DIR=folder, PATH=folder+':'+os.environ['PATH'])
            scripts = Path(__file__).resolve().parents[1]/'selfhost'
            subprocess.run(['bash',scripts/'backup.sh'],env=env,check=True)
            archive = next((temp/'backups').glob('*.tar.gz'))
            next(temp.glob('state/analytics/*/*/*.sqlite')).rename(temp/'missing')
            self.assertNotEqual(subprocess.run(['bash',scripts/'backup.sh'], env=env,
                                               capture_output=True).returncode,0)
            subprocess.run(['bash',scripts/'restore.sh',archive],env=env,check=True)
            self.assertEqual(check(temp/'state'),1)
        next(self.root.glob('analytics/*/*/*.sqlite')).rename(self.root/'missing')
        with self.assertRaises(sqlite3.OperationalError):
            check(self.root)


if __name__ == '__main__':
    unittest.main()
