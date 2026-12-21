import type { RowsData } from '../../src/views/protocol';
import { CellView } from '../ui/TableCells';
export function TableRenderer({ data, open, network = false }: { data: RowsData; network?: boolean; open: (href: string) => void }) {
  return <div className="dt-embed-scroll"><table>
    <thead><tr>{data.columns.map(c => <th key={c.id}>{c.name}</th>)}</tr></thead>
    <tbody>{data.rows.map(r => <tr key={r.id}>{data.columns.map(c => <td key={c.id}>{network && c.type === "relation" ? (r.links[c.id] ?? []).filter(l => !l.missing).map(l => l.title).join(", ") : <CellView col={c} row={r} onOpen={open} />}</td>)}</tr>)}</tbody>
  </table></div>;
}
