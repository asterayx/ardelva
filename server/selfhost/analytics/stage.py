"""Offline operator import. Only completed, immutable revisions become addressable."""
import csv
import hashlib
import json
import os
import re
import sqlite3
import sys
import tempfile
import time
import zipfile
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, localcontext
from pathlib import Path
from xml.etree import ElementTree as ET


def sheets(path, width):
    if path.suffix.lower() == '.csv':
        with path.open(encoding='utf-8-sig', newline='') as stream:
            yield csv.reader(stream, strict=True)
        return
    with zipfile.ZipFile(path) as archive:
        if sum(f.file_size for f in archive.infolist()) > 8 << 30:
            raise ValueError('xlsx size')
        def metadata(name):
            if archive.getinfo(name).file_size > 4 << 20:
                raise ValueError('xlsx metadata size')
            return ET.fromstring(archive.read(name))

        workbook = metadata('xl/workbook.xml')
        if any(x.get('date1904') in ('1', 'true') for x in workbook.iter()):
            raise ValueError('1904 epoch unsupported')
        strings = []
        if 'xl/sharedStrings.xml' in archive.namelist():
            if archive.getinfo('xl/sharedStrings.xml').file_size > 16 << 20:
                raise ValueError('large shared dictionary: use CSV')
            strings = [''.join(t.text or '' for t in s.iterfind('.//{*}t'))
                       for s in ET.fromstring(archive.read('xl/sharedStrings.xml'))]
        # Worksheet ordinals and ZIP entry names need not agree with tab order.
        rels = {r.attrib['Id']: r for r in metadata('xl/_rels/workbook.xml.rels')}
        seen = set()
        for sheet in workbook.findall('{*}sheets/{*}sheet'):
            rel = rels[next(v for k, v in sheet.attrib.items() if k.endswith('}id'))]
            target = rel.attrib['Target']
            name = target[1:] if target.startswith('/') else 'xl/' + target
            if (not rel.attrib['Type'].endswith('/worksheet') or rel.get('TargetMode', 'Internal') != 'Internal'
                    or not re.fullmatch(r'xl/worksheets/[^/]+[.]xml', name) or name in seen):
                raise ValueError('unsupported worksheet relationship')
            seen.add(name)
            with archive.open(name) as xml:
                yield worksheet(xml, strings, width)


def worksheet(xml, strings, width):
    for event, el in ET.iterparse(xml, events=('start', 'end')):
        if event == 'start' and el.tag.endswith('}sheetData'):
            data = el
        if event != 'end' or not el.tag.endswith('}row'):
            continue
        row = [None] * width
        col = 0
        for c in el:
            if not c.tag.endswith('}c'):
                continue
            ref = c.get('r')
            if ref is None:
                col += 1
            else:
                match = re.fullmatch(r'([A-Z]{1,3})[1-9][0-9]*', ref)
                if not match:
                    raise ValueError('invalid cell address')
                pos = 0
                for letter in match[1]:
                    pos = pos * 26 + ord(letter) - 64
                if pos <= col:
                    raise ValueError('out-of-order Excel cell')
                col = pos
            kind = c.get('t', 'n')
            if kind not in ('n', 's', 'b', 'inlineStr', 'd') or c.find('{*}f') is not None:
                raise ValueError('unsupported Excel cell ' + (ref or str(col)))
            value = c.findtext('{*}v')
            if kind == 'inlineStr':
                value = ''.join(t.text or '' for t in c.iterfind('.//{*}t'))
            if value is not None:
                if col > width or (kind == 's' and not 0 <= int(value) < len(strings)):
                    raise ValueError('invalid Excel column or string reference')
                row[col - 1] = strings[int(value)] if kind == 's' else value
        data.clear()
        yield row


def convert(x, field, excel):
    if x is None or x == '':
        if field.get('nullable'):
            return None
        raise ValueError('missing ' + field['id'])
    kind = field['type']
    if len(x) > 4096 or '\0' in x:
        raise ValueError('cell size')
    if kind == 'string':
        return x
    if kind in ('date', 'datetime'):
        if excel and re.fullmatch(r'\d+(\.\d+)?', x):
            ms = round(Decimal(x) * 86400000)
            if ms < 61 * 86400000 or (kind == 'date' and ms % 86400000):
                raise ValueError('Excel date')
            dt = datetime(1899, 12, 30) + timedelta(milliseconds=ms)
            return dt.date().isoformat() if kind == 'date' else dt.isoformat(timespec='milliseconds')
        if kind == 'date':
            return date.fromisoformat(x).isoformat()
        dt = datetime.fromisoformat(x)
        if dt.tzinfo or dt.microsecond % 1000 or 'T' not in x:
            raise ValueError('local ISO datetime, millisecond precision required')
        return dt.isoformat(timespec='milliseconds')
    if kind == 'boolean':
        return {'true': 1, 'false': 0, '0': 0, '1': 1}[x.lower()]
    if not re.fullmatch(r'[+-]?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?', x) or len(x) > 64:
        raise ValueError('invalid numeric cell')
    with localcontext() as ctx:
        ctx.prec = 80
        val = Decimal(x).scaleb(field.get('scale', 0))
        if val and not -80 <= val.adjusted() <= 18:
            raise ValueError('numeric range')
        if val != round(val) and not (excel and field.get('excelNoise') and abs(val-round(val)) <= Decimal('0.000001')):
            raise ValueError('scale ' + field['id'])
        return round(val)


def stage(root, org, space, schema, path):
    start = time.monotonic()
    if not all(re.fullmatch('[a-zA-Z0-9_-]{1,128}', x) for x in (org, space)):
        raise ValueError('scope')
    directory = Path(root, 'analytics', org, space)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1 << 20), b''):
            digest.update(chunk)
    # Do not reuse worksheets staged by the old filename-order importer.
    importer = 2 if path.suffix.lower() == '.xlsx' else 1
    revision = hashlib.sha256(json.dumps([importer, schema, digest.hexdigest(), path.suffix.lower()],
                                         sort_keys=True).encode()).hexdigest()
    target = directory / (revision + '.sqlite')
    if target.exists():
        return revision
    # Deriving access cannot mutate the caller's manifest or relax explicit restrictions.
    fields = [dict(column) for column in schema['columns']]
    schema = dict(schema, columns=fields)
    if set(schema) - {"count", "source", "license", "columns", "indexes", "unique"}:
        raise ValueError("unsupported policy or schema option")
    if not 1 <= len(fields) <= 40 or not schema.get("source") or not schema.get("license"):
        raise ValueError('schema')
    ids = {}
    raw = []
    types = []
    names = set()
    for i, f in enumerate(fields):
        key = f['id']
        if set(f) - {"id","name","description","type","access","scale","precision","nullable","unit","multiply","original","excelNoise"}:
            raise ValueError("unsupported field option")
        if type(f.get("precision",19)) is not int or not 1 <= f.get("precision",19) <= 19:
            raise ValueError("precision")
        if (not re.fullmatch('[a-zA-Z][a-zA-Z0-9_]{0,39}', key)
                or key in ids or key in ('constructor', 'prototype', 'rowId')
                or not 1 <= len(f['name']) <= 80 or f['name'] in names
                or f['type'] not in ('string', 'date', 'datetime', 'integer', 'decimal', 'boolean')
                or type(f.get('scale', 0)) is not int
                or not 0 <= f.get('scale', 0) <= (12 if f['type'] == 'decimal' else 0)
                or f.get('access', 'read') not in ('hidden', 'read')):
            raise ValueError('invalid field')
        names.add(f['name'])
        if 'multiply' in f:
            a, b = [fields[ids[x]] for x in f['multiply']]
            if (any(x['type'] not in ('integer', 'decimal') for x in [a, b, f])
                    or a.get('scale', 0)+b.get('scale', 0) != f.get('scale', 0)):
                raise ValueError('invalid product')
            if any(x.get('access') == 'hidden' for x in [a, b]):
                f['access'] = 'hidden'
        elif 'original' in f:
            src = fields[ids[f['original']]]
            if f['type'] != 'string' or src not in raw:
                raise ValueError('invalid original')
            if src.get('access') == 'hidden':
                f['access'] = 'hidden'
        else:
            raw.append(f)
        ids[key] = i
        types.append('TEXT' if f['type'] in ('string', 'date', 'datetime') else 'INTEGER')
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        dbfile = Path(tmp, 'stage')
        db = sqlite3.connect(dbfile)
        db.execute('pragma cache_size=-16384')
        db.execute('pragma temp_store=file')
        db.execute('pragma journal_mode=off')
        db.execute('create table records(' + ','.join(f'c{i} {t}' for i, t in enumerate(types)) + ') strict')
        insert = 'insert into records values(' + ','.join('?'*len(fields)) + ')'
        n = 0
        for rows in sheets(path, len(raw)):
            if next(rows) != [x['name'] for x in raw]:
                raise ValueError('header')
            for row in rows:
                try:
                    if len(row) != len(raw):
                        raise ValueError('width')
                    source = dict(zip([x['id'] for x in raw], row))
                    values = []
                    for f in fields:
                        if 'multiply' in f:
                            a, b = [values[ids[x]] for x in f['multiply']]
                            v = None if a is None or b is None else a*b
                        elif 'original' in f:
                            v = source[f['original']]
                        else:
                            v = convert(source[f['id']], f, path.suffix.lower() == '.xlsx')
                        if v is None and not f.get('nullable'):
                            raise ValueError('null')
                        if isinstance(v, int) and abs(v) >= 10**f.get('precision', 19):
                            raise ValueError('precision')
                        values.append(v)
                    db.execute(insert, values)
                except Exception as e:
                    raise ValueError(f'record {n+1}') from e
                n += 1
                if n % 5000 == 0:
                    db.commit()
                if n % 100000 == 0:
                    print(n, file=sys.stderr, flush=True)
        db.commit()
        if not n or n != schema['count']:
            raise ValueError(f'count {n}')
        indexed = time.monotonic()
        print('import', indexed-start, dbfile.stat().st_size, file=sys.stderr)
        def index_column(key):
            if isinstance(key, str):
                return 'c'+str(ids[key])
            if set(key) != {'columnId', 'bucket'}:
                raise ValueError('invalid index')
            pos = ids[key['columnId']]
            if fields[pos]['type'] not in ('date', 'datetime'):
                raise ValueError('date index')
            length = {'year': 4, 'month': 7, 'day': 10}[key['bucket']]
            return f'substr(c{pos},1,{length})'

        for i, keys in enumerate(schema.get('indexes', [])):
            cols = ','.join(index_column(x) for x in keys)
            db.execute(f'create index i{i} on records({cols})')
        for key in schema.get('unique', []):
            db.execute(f'create unique index u{ids[key]} on records(c{ids[key]})')
        db.execute('analyze')
        meta = dict(schema, org=org, space=space, revision=revision, schemaVersion=1,
                    hash=digest.hexdigest(), created=datetime.now(timezone.utc).isoformat())
        db.execute('create table metadata(data text)')
        db.execute('insert into metadata values(?)', (json.dumps(meta),))
        db.commit()
        db.close()
        print('index', time.monotonic()-indexed, dbfile.stat().st_size, file=sys.stderr)
        dbfile.chmod(0o400)
        try:
            os.link(dbfile, target)
        except FileExistsError:
            # A concurrent importer completed the identical immutable revision.
            pass
        fd = os.open(directory, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    return revision


if __name__ == '__main__':
    root, org, space, manifest, filename = sys.argv[1:]
    print(stage(root, org, space, json.loads(Path(manifest).read_text()), Path(filename)))
