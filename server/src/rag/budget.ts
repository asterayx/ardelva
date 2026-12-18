import { addMissingColumns } from "../schema";

// Limits on document embeddings, never on text coverage or the number of files.
// Reserve capacity when the passage is committed, even without a provider.
export const DOCUMENT_VECTORS = 60;
export const PERSONAL_DOCUMENT_VECTORS = 50_000;
export const TEAM_DOCUMENT_VECTORS = 500_000;

type Table = "memory_chunks" | "team_passages";

// Count reservations in the same SQLite transaction as the source. Avoid a
// full count on every ingestion. Conversations have their own retention policy.
export function initBudget(db: SqlStorage, table: Table) {
  addMissingColumns(db, table, ["dense INTEGER NOT NULL DEFAULT 1"]);
  const counter = table + "_budget";
  const used = (p: string) => table === "memory_chunks"
    ? `${p}dense=1 AND ${p}source IN ('note','document')` : `${p}dense=1`;
  db.exec(`CREATE TABLE IF NOT EXISTS ${counter}(id INTEGER PRIMARY KEY, used INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS ${counter}_add AFTER INSERT ON ${table} WHEN ${used("NEW.")} BEGIN
      UPDATE ${counter} SET used=used+1 WHERE id=1;
    END;
    CREATE TRIGGER IF NOT EXISTS ${counter}_remove AFTER DELETE ON ${table} WHEN ${used("OLD.")} BEGIN
      UPDATE ${counter} SET used=used-1 WHERE id=1;
    END;
    CREATE TRIGGER IF NOT EXISTS ${counter}_change AFTER UPDATE OF dense ON ${table}
    WHEN NEW.dense<>OLD.dense BEGIN
      UPDATE ${counter} SET used=used+(${used("NEW.")})-(${used("OLD.")}) WHERE id=1;
    END;`);
  if (!db.exec(`SELECT 1 FROM ${counter} WHERE id=1`).toArray().length) {
    // Older stores may have neither the original attachment nor a live
    // conversation. Keep their text and sample existing vectors in SQL.
    const personal = table === "memory_chunks";
    const ceiling = personal ? PERSONAL_DOCUMENT_VECTORS : TEAM_DOCUMENT_VECTORS;
    const identity = personal ? "source,source_id" : "id";
    const ord = personal ? "ord" : "part";
    const clear = personal ? "embedding=NULL,embed_sig=NULL" : "vector=NULL,signature=NULL";
    if (db.exec(`SELECT 1 FROM ${table} WHERE ${used("")} AND ${ord}>=? LIMIT 1`,DOCUMENT_VECTORS).toArray().length) {
      // Select one existing row at each of 60 evenly spaced positions,
      // including both ends. Do not load the vectors or bodies into JS.
      db.exec(`WITH positions AS (
        SELECT rowid AS rid,row_number() OVER w - 1 AS pos,count(*) OVER (PARTITION BY ${identity}) AS n
        FROM ${table} WHERE ${used("")}
        WINDOW w AS (PARTITION BY ${identity} ORDER BY ${ord},rowid)
      ) UPDATE ${table} SET dense=0,${clear} WHERE rowid IN (
        SELECT rid FROM positions WHERE n>? AND pos>0 AND
          pos*${DOCUMENT_VECTORS-1}/(n-1)=(pos-1)*${DOCUMENT_VECTORS-1}/(n-1)
      )`, DOCUMENT_VECTORS);
    }
    db.exec(`UPDATE ${table} SET dense=0,${clear} WHERE rowid IN (
      SELECT rowid FROM ${table} WHERE ${used("")} ORDER BY rowid LIMIT -1 OFFSET ?
    )`,ceiling);
    db.exec(`INSERT INTO ${counter} SELECT 1,count(*) FROM ${table} WHERE ${used("")}`);
  }
}

export function available(db: SqlStorage, table: Table, ceiling: number, released = 0) {
  const { used } = db.exec<{used:number}>(`SELECT used FROM ${table}_budget WHERE id=1`).one();
  return Math.max(0, Math.min(DOCUMENT_VECTORS, ceiling - used + released));
}

// Stratify by position first, so a dense appendix cannot take every slot.
// Within each stratum prefer section starts, identifiers and varied content.
function information(text: string) {
  const heading = /(?:^|\n)\s*(?:#{1,6} |第[一二三四五六七八九十百0-9]+[章节]|--- 第 \d+ 页)/.test(text);
  const identifier = /[A-Za-z]{1,20}[-_]?[0-9]{2,}|\d{5,}/.test(text);
  const diversity = new Set(text.slice(0, 512)).size;
  return Number(heading) * 120 + Number(identifier) * 60 + Math.min(120, diversity);
}

export function vectorParts(parts: readonly string[], budget = DOCUMENT_VECTORS): Set<number> {
  const n = parts.length, k = Math.min(n, Math.max(0, Math.floor(budget)));
  const selected = new Set<number>();
  for (let i = 0; i < k; i++) {
    let best = Math.floor(i * n / k);
    const end = Math.floor((i + 1) * n / k);
    if (i === k - 1 && k > 1) best = n - 1;
    else if (i > 0 && end - best > 1) {
      let score = -1;
      for (let j = best; j < end; j++) {
        const value = information(parts[j]);
        if (value > score) { best = j; score = value; }
      }
    }
    selected.add(best);
  }
  return selected;
}
