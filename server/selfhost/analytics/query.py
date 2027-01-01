"""One bounded, read-only process per request. No SQL crosses the binding."""
import hashlib
import json
import re
import resource
import sqlite3
import sys
import time
from decimal import Decimal, localcontext
from pathlib import Path
from stage import convert


def require(condition):
    if not condition:
        raise ValueError('invalid or unsupported query')


def allowed(obj, keys):
    require(isinstance(obj, dict) and not obj.keys() - set(keys.split()))


def render(v, field):
    if v is None or isinstance(v, str):
        return v
    if field['type'] == 'boolean':
        return bool(v)
    return format(Decimal(v).scaleb(-field.get('scale', 0)), 'f')


def bucket(col, unit):
    return {
        'day': f'substr({col},1,10)', 'month': f'substr({col},1,7)',
        'year': f'substr({col},1,4)',
        'quarter': f"substr({col},1,4)||'-Q'||((cast(substr({col},6,2) as integer)+2)/3)",
        'week': f"date({col},'-6 days','weekday 1')"
    }[unit]


def compare_ratio(a, b):
    # SQLite supplies only the non-NULL sum/count strings. Cross products
    # use arbitrary precision even if each sum approaches the int64 limit.
    x, n = map(int, a.split('/'))
    y, m = map(int, b.split('/'))
    return (x*m > y*n) - (x*m < y*n)


def execute(root, request, diagnostics=False):
    org, space = request['org'], request['space']
    require(all(re.fullmatch('[a-zA-Z0-9_-]{1,128}', x) for x in (org, space)))
    fields = {}

    def attach(ref, prefix):
        rev = ref['revision']
        require(re.fullmatch('[a-f0-9]{64}', rev))
        uri = Path(root, 'analytics', org, space, rev+'.sqlite').resolve().as_uri() + '?mode=ro&immutable=1'
        if prefix:
            conn = db
            conn.execute('attach database ? as other', (uri,))
        else:
            conn = sqlite3.connect(uri, uri=True)
            conn.execute('pragma trusted_schema=off')
            conn.execute('pragma temp_store=file')
            conn.execute('pragma cache_size=-16384')
        meta = json.loads(conn.execute('select data from ' + ('other.' if prefix else '') + 'metadata').fetchone()[0])
        require((meta['org'], meta['space'], meta['revision'], meta['schemaVersion']) == (org, space, rev, 1))
        for i, field in enumerate(meta['columns']):
            if ref['admin'] or field.get('access', 'read') == 'read':
                fields[prefix + field['id']] = (('b' if prefix else 'a') + '.c' + str(i), field)
        return conn, meta

    db, meta = attach(request, '')
    schema = [f for _, f in fields.values()]
    result = dict(revision=meta['revision'], count=meta['count'], source=meta['source'],
                  license=meta['license'], hash=meta['hash'], created=meta['created'],
                  schemaVersion=1, columns=schema)
    if request.get('describe'):
        return result
    q = request['query']
    allowed(q, 'kind filters filterGroups match search columns sorts limit offset cursor groupBy metrics join scores')
    require(q.get('kind', 'rows') in ('rows', 'aggregate'))
    agg = q.get('kind') == 'aggregate'
    limit = q.get('limit', 50)
    offset = q.get('offset', 0)
    require(type(limit) is int and 1 <= limit <= 100 and type(offset) is int and 0 <= offset <= 100000000)
    skip = 0 if 'cursor' in q else offset
    src = ' records a'
    if 'join' in q:
        j = q['join']
        allowed(j, 'tableId left right')
        _, other = attach(request['other'], 'right.')
        require(j['right'] in other.get('unique', []))
        left, lf = fields[j['left']]
        right, rf = fields['right.' + j['right']]
        require(left.startswith('a.') and lf['type'] == rf['type'] and lf.get('scale', 0) == rf.get('scale', 0))
        src += f' left join other.records b on {left}={right}'
        result['join'] = dict(tableId=j['tableId'], revision=other['revision'], source=other['source'],
                              license=other['license'], columns=[f for k, (_, f) in fields.items() if k.startswith('right.')])
    db.execute('pragma query_only=on')
    args = []

    def bind(v):
        args.append(v)
        return '?'

    def literal(value, spec):
        require(type(value) in (int, str, float, bool) and value != '')
        # JSON numbers have already crossed workerd's binary64 boundary.
        # Larger integers and precision-sensitive decimals must arrive as text.
        if type(value) in (int, float):
            require(abs(value) <= 9007199254740991)
            if spec['type'] == 'decimal':
                require(abs(Decimal(str(value)).scaleb(spec.get('scale', 0))) <= 9007199254740991)
        return convert(str(value).lower() if type(value) is bool else str(value), spec, False)

    def predicate(f):
        allowed(f, 'column op value')
        col, spec = fields[f['column']]
        op = f['op']
        if op in ('empty', 'not_empty'):
            return col + (' is null' if op == 'empty' else ' is not null')
        value = f['value']
        if op == 'in':
            require(isinstance(value, list) and 1 <= len(value) <= 100)
            return col+' in ('+','.join(bind(literal(x, spec)) for x in value)+')'
        require(type(value) in (int, str, float, bool) and value != '')
        if op in ('starts_with', 'not_starts_with'):
            require(spec['type'] == 'string' and isinstance(value, str))
            return f'instr(lower({col}),lower({bind(value)}))' + ('=1' if op == 'starts_with' else '!=1')
        if op in ('contains', 'not_contains'):
            require(spec['type'] == 'string')
            return f'instr(lower({col}),lower({bind(value)}))' + ('>0' if op == 'contains' else '=0')
        sign = {'eq': '=', 'ne': '!=', 'gt': '>', 'gte': '>=', 'lt': '<', 'lte': '<='}[op]
        return col + sign + bind(literal(value, spec))

    def combine(group, terms):
        return '(' + {'all': ' and ', 'any': ' or '}[group.get('match', 'all')].join(terms) + ')'

    terms = [predicate(f) for f in q.get('filters', [])]
    for group in q.get('filterGroups', []):
        allowed(group, 'filters match id')
        if group['filters']:
            terms.append(combine(group, [predicate(f) for f in group['filters']]))
    clauses = [combine(q, terms)] if terms else []
    if q.get('search'):
        require(isinstance(q['search'], str) and any(f['type']=='string' for _, f in fields.values()))
        clauses.append('('+' or '.join(f'instr(lower({c}),lower({bind(q["search"])}))>0'
                                       for c, f in fields.values() if f['type'] == 'string')+')')
    require(len(args) <= 500)
    where = ' where ' + (' and '.join(clauses) or '1')
    start = time.monotonic()
    matched = db.execute('select count(*) from '+src+where, args).fetchone()[0] if clauses else meta['count']
    result.update(matched=matched, offset=offset, limit=limit)
    sorts = q.get('sorts', [])
    require(len(sorts) <= 1)
    sort = sorts[0] if sorts else {}
    allowed(sort, 'column desc')
    require(type(sort.get('desc', False)) is bool)
    desc = sort.get('desc', False)
    direction = ' desc' if desc else ' asc'
    outputs = {}
    select = []
    order = []
    group_sql = ''
    if agg:
        require(not {'columns', 'cursor'} & q.keys() and 1 <= len(q['metrics']) <= 10)
        groups = q.get('groupBy', [])
        require(len(groups) <= 5)
        for g in groups:
            allowed(g, 'columnId bucket')
            key = g['columnId']
            c, f = fields[key]
            require(key not in outputs)
            if 'bucket' in g:
                require(f['type'] in ('date', 'datetime'))
                c = bucket(c, g['bucket'])
            select.append(c)
            outputs[key] = f
        require(not offset or groups)
        if groups:
            group_sql = ' group by ' + ','.join(str(i+1) for i in range(len(groups)))
        reserved = {m['id']+'_ratio' for m in q['metrics'] if m['fn']=='avg'}
        require(not reserved.intersection(outputs))
        for m in q['metrics']:
            allowed(m, 'id fn columnId')
            key, fn = m['id'], m['fn']
            require(key not in reserved and key not in outputs and re.fullmatch('[a-zA-Z][a-zA-Z0-9_]{0,39}', key))
            c, f = fields[m['columnId']] if 'columnId' in m else ('*', {})
            require(fn == 'count' or f)
            if fn in ('sum', 'avg'):
                require(f['type'] in ('integer', 'decimal'))
            if fn == 'count_distinct':
                expr = f'count(distinct {c})'
            elif fn == 'avg':
                # Keep the numerator and denominator exact, round only for display.
                expr = f"sum({c})||'/'||count({c})"
            else:
                require(fn in ('sum', 'min', 'max', 'count'))
                expr = f'{fn}({c})'
            select.append(expr)
            outputs[key] = {'type': 'integer'} if fn.startswith('count') else dict(f, fn=fn)
        # Percent-rank across all groups, before ordering or limiting. Equal
        # metric values receive the same score. Never rank the text AVG ratio.
        scores = q.get('scores', [])
        require(len(scores) <= 3)
        for score in scores:
            allowed(score, 'metric id')
            key, metric = score['id'], score['metric']
            require(key not in reserved and key not in outputs and re.fullmatch('[a-zA-Z][a-zA-Z0-9]{0,39}', key))
            require(metric in [m['id'] for m in q['metrics']] and outputs[metric].get('fn') != 'avg')
            expr = select[list(outputs).index(metric)]
            select.append(f'min(5,1+cast(5*percent_rank() over(order by {expr}) as integer))')
            outputs[key] = dict(type='integer')
        if sort:
            k = sort['column']
            collation = ''
            if outputs[k].get('fn') == 'avg':
                db.create_collation('exact_ratio', compare_ratio)
                collation = ' collate exact_ratio'
            order.append(str(list(outputs).index(k)+1)+collation+direction)
        order.extend(str(i+1) for i in range(len(groups)))
        select.append('count(*) over()')
    else:
        require(not {'metrics', 'groupBy', 'scores'} & q.keys())
        keys = q.get('columns', list(fields))
        require(isinstance(keys, list) and 1 <= len(keys) <= 80 and len(set(keys)) == len(keys))
        for key in keys:
            col, f = fields[key]
            outputs[key] = f
            select.append(col)
        by = fields[sort['column']][0] if sort else 'a.rowid'
        order = [by+direction, 'a.rowid'+direction]
        select.extend([by, 'a.rowid'])
        fingerprint = hashlib.sha256(json.dumps([meta['revision'], result.get('join'),
            {k: v for k, v in q.items() if k not in ('cursor', 'offset')}], sort_keys=True).encode()).hexdigest()
        if 'cursor' in q:
            token, value, rid, pos = q['cursor']
            require(token == fingerprint and type(rid) is int and pos == offset)
            op = '<' if desc else '>'
            if value is None:
                where += f' and (({by} is null and a.rowid{op}?)' + (')' if desc else f' or {by} is not null)')
                args.append(rid)
            elif sort:
                if fields[sort['column']][1]['type'] in ('integer', 'decimal', 'boolean'):
                    value = int(value)
                where += f' and (({by},a.rowid){op}(?,?)' + (f' or {by} is null)' if desc else ')')
                args.extend([value, rid])
            else:
                where += f' and a.rowid{op}?'
                args.append(rid)
        elif offset and not sort and not clauses:
            # Immutable imports have dense 1-based rowids and joins cannot
            # multiply rows. Seek directly instead of walking the prefix.
            where += ' and a.rowid>?'
            args.append(offset)
            skip = 0
    sql = 'select '+','.join(select)+' from '+src+where+group_sql
    if order:
        sql += ' order by '+','.join(order)
    sql += ' limit ? offset ?'
    args.extend([limit, skip])
    if diagnostics:
        result['plan'] = [row[3] for row in db.execute('explain query plan '+sql, args)]
    rows = []
    total = matched if not agg else 0
    for values in db.execute(sql, args):
        row = {}
        for (key, f), v in zip(outputs.items(), values):
            if f.get('fn') == 'avg' and v is not None:
                num, den = v.split('/')
                with localcontext() as ctx:
                    ctx.prec = 48
                    row[key] = format(Decimal(num).scaleb(-f.get('scale', 0))/int(den), '.12f')
                row[key + '_ratio'] = [render(int(num), f), den]
            else:
                row[key] = render(v, f)
        if agg:
            total = values[-1]
        else:
            row['rowId'] = str(values[-1])
        rows.append(row)
    if not agg and rows and offset + len(rows) < total:
        result['cursor'] = [fingerprint, None if values[-2] is None else str(values[-2]), values[-1], offset+len(rows)]
    result.update(rows=rows, total=total, truncated=offset > 0 or offset+len(rows) < total,
                  executionMs=round((time.monotonic()-start)*1000, 2))
    db.close()
    return result


if __name__ == '__main__':
    resource.setrlimit(resource.RLIMIT_AS, (256 << 20,)*2)
    resource.setrlimit(resource.RLIMIT_FSIZE, (512 << 20,)*2)
    resource.setrlimit(resource.RLIMIT_CPU, (12,)*2)
    try:
        data = execute(sys.argv[1], json.load(sys.stdin))
        print(json.dumps(data, ensure_ascii=False, allow_nan=False))
    except (OverflowError, sqlite3.DataError):
        print('{"error":"NUMERIC_OVERFLOW"}')
    except sqlite3.Error as e:
        print(json.dumps(dict(error='NUMERIC_OVERFLOW' if 'overflow' in str(e) else 'SNAPSHOT_UNAVAILABLE')))
    except Exception:
        print('{"error":"INVALID_QUERY"}')
