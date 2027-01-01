"""Check Org references on a stopped selfhost snapshot before accepting it."""
import json
import re
import sqlite3
import sys
from pathlib import Path


def check(state):
    checked = set()
    for path in state.glob('v3/do/*-Org/*.sqlite'):
        if path.stem == 'metadata':
            continue
        db = sqlite3.connect(path.resolve().as_uri()+'?mode=ro', uri=True)
        db.execute('pragma trusted_schema=off')
        if not db.execute("select 1 from sqlite_master where type='table' and name='space_items'").fetchone():
            db.close()
            continue
        for space, extra in db.execute("select space,extra from space_items where kind='table'"):
            rev = json.loads(extra or '{}').get('analyticalRevision')
            if not rev:
                continue
            org = db.execute("select value from kv where key='id'").fetchone()[0]
            if not re.fullmatch('[a-f0-9]{64}', rev) or not all(
                    re.fullmatch('[a-zA-Z0-9_-]{1,128}', x) for x in [org, space]):
                raise ValueError('Invalid analytics reference')
            target = state / 'analytics' / org / space / (rev + '.sqlite')
            if target in checked:
                continue
            data = sqlite3.connect(target.resolve().as_uri()+'?mode=ro&immutable=1', uri=True)
            data.execute('pragma trusted_schema=off')
            meta = json.loads(data.execute('select data from metadata').fetchone()[0])
            if ((meta['org'], meta['space'], meta['revision'], meta['schemaVersion']) != (org, space, rev, 1)
                    or data.execute('pragma quick_check').fetchone() != ('ok',)
                    or data.execute('select count(*) from records').fetchone()[0] != meta['count']):
                raise ValueError('Invalid snapshot: ' + rev)
            data.close()
            checked.add(target)
        db.close()
    return len(checked)


if __name__ == '__main__':
    print('Verified analytics snapshots:', check(Path(sys.argv[1])))
