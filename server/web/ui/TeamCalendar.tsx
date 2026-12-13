import { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { RecordData, Field } from "../../src/org/spaceTypes";
import { t } from "../lib/i18n";
type Props = {
  drag: (r: RecordData) => void;
  drop: (value: string) => void;
  end: () => void;
  rows: RecordData[];
  date: Field;
  title: Field;
  editable: boolean;
  edit: (r: RecordData) => void;
};
export function TeamCalendar({ rows, date, title, editable, edit, drag, drop, end }: Props) {
  const dates = rows.filter((r) => !r.deleted);
  const first = dates
    .map((r) => r.cells[date.id])
    .filter(Boolean)
    .sort()[0];
  const [month, move] = useState(() => (first || new Date().toISOString()).slice(0, 7));
  const [year, index] = month.split("-").map(Number);
  const shift = (by: number) => move(new Date(Date.UTC(year, index - 1 + by, 1)).toISOString().slice(0, 7));
  const offset = (new Date(Date.UTC(year, index - 1, 1)).getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(year, index, 0)).getUTCDate();
  const group = new Map<string, RecordData[]>();
  for (const r of dates) {
    const key = (r.cells[date.id] ?? "").slice(0, 10);
    if (!group.has(key)) group.set(key, []);
    group.get(key)!.push(r);
  }
  const card = (r: RecordData) => (
    <button
      draggable={editable && !date.time}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", r.id);
        drag(r);
      }}
      onDragEnd={end}
      className="team-event"
      key={r.id}
      disabled={!editable}
      onClick={() => edit(r)}
    >
      {r.display?.[title.id] || r.cells[title.id] || "—"}
    </button>
  );
  return (
    <>
      <div className="team-line">
        <button className="btn sm" aria-label={t("上个月")} onClick={() => shift(-1)}>
          <ChevronLeft size={16} />
        </button>
        <strong>{month}</strong>
        <button className="btn sm" aria-label={t("下个月")} onClick={() => shift(1)}>
          <ChevronRight size={16} />
        </button>
      </div>
      <div className="team-lanes calendar">
        {Array.from({ length: 7 }, (_, i) => (
          <small key={i}>
            {new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" }).format(
              Date.UTC(2024, 0, i + 1),
            )}
          </small>
        ))}
        {Array.from({ length: days }, (_, i) => (
          <div
            className="team-day"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              drop(month + "-" + String(i + 1).padStart(2, "0"));
            }}
            key={i}
            style={i ? undefined : { gridColumnStart: offset + 1 }}
          >
            <small>{i + 1}</small>
            {group.get(month + "-" + String(i + 1).padStart(2, "0"))?.map(card)}
          </div>
        ))}
      </div>
      {group.has("") && (
        <div className="team-line">
          {t("未设日期")}
          {group.get("")!.map(card)}
        </div>
      )}
    </>
  );
}
