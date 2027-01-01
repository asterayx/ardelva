"""Generate only synthetic transactions. Never append these to the retail workbook."""
import csv
import tempfile
from stage import Path, stage, sys

root, org, space, count = sys.argv[1:]
with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp, 'sales.csv')
    with path.open('w') as stream:
        out = csv.writer(stream)
        out.writerow(['Country', 'Date', 'Customer', 'Amount', 'Cost'])
        for n in range(int(count)):
            out.writerow([f'C{n%50}', f'2025-{n%12+1:02d}-{n%28+1:02d}',
                          str(n%10000) if n % 11 else '', (n%10000)-100, 1])
    print(stage(root, org, space, dict(source='Synthetic', license='CC0', count=int(count),
        columns=[dict(id='country', name='Country', type='string'),
                 dict(id='date', name='Date', type='date'),
                 dict(id='customer', name='Customer', type='string', nullable=True),
                 dict(id='amount', name='Amount', type='decimal', scale=2),
                 dict(id='cost', name='Cost', type='integer', access='hidden'),
                 dict(id='internal', name='Internal', type='decimal', scale=2, multiply=['amount', 'cost'])],
        indexes=[['country', 'amount'], ['customer'], ['amount'], ['date', 'amount'], [dict(columnId='date', bucket='month'), 'amount']]), path))
