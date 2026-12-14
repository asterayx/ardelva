import type { RowsData } from '../../src/views/protocol';
import { CellView } from '../ui/TableCells';
export function TableRenderer({ data, open }: { data: RowsData; open: (href: string) => void }) {
  return <div className="dt-embed-scroll"><table>
    <thead><tr>{data.columns.map(c => <th key={c.id}>{c.name}</th>)}</tr></thead>
    <tbody>{data.rows.map(r => <tr key={r.id}>{data.columns.map(c => <td key={c.id}><CellView col={c} row={r} onOpen={open} /></td>)}</tr>)}</tbody>
  </table></div>;
}
