"""Check Org references on a stopped selfhost snapshot before accepting it."""
import json
import re
import sqlite3
import sys
from pathlib import Path


def node_orgs(state):
    # Native Node has one database per object. Walk the authoritative
    # catalog so a missing Org database cannot look like an empty backup.
    db = sqlite3.connect((state / 'catalog.db').resolve().as_uri()+'?mode=ro', uri=True)
    try:
        db.execute('pragma trusted_schema=off')
        for (key,) in db.execute("select id from objects where kind='ORG'"):
            if not re.fullmatch('[a-f0-9]{64}', key):
                raise ValueError('Invalid Org identifier')
            yield state / (key + '.db')
    finally:
        db.close()


def check(state, *, node=False):
    checked = set()
    paths = node_orgs(state) if node else state.glob('v3/do/*-Org/*.sqlite')
    for path in paths:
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
    print('Verified analytics snapshots:', check(Path(sys.argv[1]), node=sys.argv[2:] == ['--node']))
