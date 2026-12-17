import type { Reminder } from "./reminders";
export function claim(sql: SqlStorage, list: Reminder[], now: number) {
  sql.exec("CREATE TABLE IF NOT EXISTS plan_delivered(id TEXT PRIMARY KEY,at INTEGER)");
  sql.exec("DELETE FROM plan_delivered WHERE at<?", now - 86400000);
  const due: Reminder[] = [];
  for (const item of list) {
    if (item.at > now) break;
    if (item.at < now - 3600000) continue;
    if (sql.exec("INSERT OR IGNORE INTO plan_delivered VALUES(?,?) RETURNING id", item.key, item.at).toArray().length)
      due.push(item);
  }
  return due;
}
