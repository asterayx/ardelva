"""Independent read-only reference for Online Retail II. Test dependency: openpyxl."""
import collections
import json
import sqlite3
import sys
from decimal import Decimal
from pathlib import Path

from openpyxl import load_workbook

book = load_workbook(sys.argv[1], read_only=True)
db = sqlite3.connect(Path(sys.argv[2]).resolve().as_uri()+'?mode=ro', uri=True)
actual = iter(db.execute('select * from records order by rowid'))
by = {k: collections.Counter() for k in ('country','month','customer','stock')}
count = missing = cancelled = 0
sales = cancellations = Decimal(0)
rfm = {}
for sheet in book:
    raw = iter(sheet.values)
    next(raw)
    for invoice, stock, description, qty, dt, value, customer, country in raw:
        count += 1
        price = Decimal(str(value)).quantize(Decimal('0.0001'))
        amount = price*qty
        customer = None if customer is None else str(customer)
        record = next(actual)
        expected = (str(invoice), str(stock), None if description is None else str(description), qty, dt.isoformat(timespec='milliseconds'),
                    int(price*10000), customer, country, int(amount*10000))
        assert expected == record[:9], (count, expected, record)
        sales += amount
        if str(invoice).upper().startswith('C'):
            cancelled += 1
            cancellations += amount
        if customer is None:
            missing += 1
        else:
            by['customer'][customer] += amount
            if qty > 0 and price > 0 and not str(invoice).upper().startswith('C'):
                row = rfm.setdefault(customer, [dt, set(), Decimal(0)])
                row[0] = max(row[0],dt)
                row[1].add(str(invoice))
                row[2] += amount
        by['country'][country] += amount
        by['month'][dt.strftime('%Y-%m')] += amount
        by['stock'][str(stock)] += amount
assert next(actual, None) is None and count == 1067371
print(json.dumps(dict(count=count,sales=sales,missing=missing,cancelled=cancelled,
    cancellations=cancellations,customers=len(by['customer']),
    groups={k:v.most_common(100) for k,v in by.items()},
    rfm=sorted([[k,v[0].isoformat(timespec='milliseconds'),len(v[1]),v[2]] for k,v in rfm.items()],
               key=lambda row:-row[3])[:20]),default=str))
