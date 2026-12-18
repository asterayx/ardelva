import type { Reminder } from "./reminders";
export function claim(sql: SqlStorage, list: Reminder[], now: number) {
  sql.exec("CREATE TABLE IF NOT EXISTS plan_delivered(id TEXT PRIMARY KEY,at INTEGER)");
  sql.exec("CREATE TABLE IF NOT EXISTS plan_missed(id TEXT PRIMARY KEY,at INTEGER)");
  const cutoff = now - 30 * 86400000;
  sql.exec("DELETE FROM plan_delivered WHERE at<?", cutoff);
  sql.exec("DELETE FROM plan_missed WHERE at<?", cutoff);
  const due: Reminder[] = [];
  for (const item of list) {
    if (item.at > now) break;
    if (item.at < cutoff) continue;
    if (sql.exec("INSERT OR IGNORE INTO plan_delivered VALUES(?,?) RETURNING id", item.key, item.at).toArray().length) {
      if (item.at < now - 3600000) sql.exec("INSERT OR IGNORE INTO plan_missed VALUES(?,?)", item.key, item.at);
      else due.push(item);
    }
  }
  return due;
}
