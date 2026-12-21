import { terms } from "./lexical";

// Only these two internal relations can be used in SQL identifiers. The index
// never owns a body, credential, ACL, ranking statistic or provider response.
type Source = "memory_chunks" | "team_passages";
const initialized = new WeakMap<SqlStorage, Map<Source, boolean>>();

export function initPostings(db: SqlStorage, source: Source): boolean {
  let flags = initialized.get(db);
  if (!flags) initialized.set(db, flags = new Map());
  if (flags.has(source)) return flags.get(source)!;
  const idx = source + "_fts";
  const dirty = idx + "_pending";
  const cols = source === "memory_chunks" ? "title,context,content" : "text,rev";
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${idx} USING fts5(
      tokens, tokenize='ascii', content='', contentless_delete=1, detail=none)`);
  } catch (error) {
    // Only unsupported SQLite capabilities permit a fallback. Never treat
    // corruption, a quota error or a failed migration as a healthy index.
    if (!/no such module|unrecognized option|no such tokenizer/i.test(String(error))) throw error;
    flags.set(source, false);
    return false;
  }
  // Mark existing rows once on upgrade. Subsequent calls are restart-safe.
  // All modifications happen in the same object transaction as the source.
  db.exec(`CREATE TABLE IF NOT EXISTS ${dirty}(id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS ${idx}_state(version INTEGER PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS ${idx}_insert AFTER INSERT ON ${source} BEGIN
      INSERT OR IGNORE INTO ${dirty} VALUES(NEW.rowid);
    END;
    CREATE TRIGGER IF NOT EXISTS ${idx}_update AFTER UPDATE OF ${cols} ON ${source} BEGIN
      INSERT OR IGNORE INTO ${dirty} VALUES(NEW.rowid);
    END;
    CREATE TRIGGER IF NOT EXISTS ${idx}_delete AFTER DELETE ON ${source} BEGIN
      DELETE FROM ${idx} WHERE rowid=OLD.rowid;
      DELETE FROM ${dirty} WHERE id=OLD.rowid;
    END;`);
  if (!db.exec(`SELECT 1 FROM ${idx}_state WHERE version=1`).toArray().length) {
    db.exec(`INSERT OR IGNORE INTO ${dirty} SELECT rowid FROM ${source}`);
    db.exec(`INSERT INTO ${idx}_state VALUES(1)`);
  }
  flags.set(source, true);
  return true;
}

// ascii tokenizer preserves non-ASCII tokens. Encode exact identifiers to
// avoid case folding, identifier punctuation and FTS query operators.
function encoded(token: string) {
  if (token[0] !== "=") return "w" + token;
  return "x" + Array.from(token.slice(1), c => c.charCodeAt(0).toString(16)).join("");
}

export function indexPassage(db: SqlStorage, source: Source, rowid: number, text: string) {
  if (!initPostings(db, source)) return;
  const tokens = new Set(terms(text));
  // The first CJK character in a question is itself a search token.
  for (const char of text) if (char.charCodeAt(0) > 0x3000) tokens.add(char);
  db.exec(`INSERT OR REPLACE INTO ${source}_fts(rowid,tokens) VALUES(?,?)`,
    rowid, [...tokens].map(encoded).join(" "));
  db.exec(`DELETE FROM ${source}_fts_pending WHERE id=?`, rowid);
}

function ready(db: SqlStorage, source: Source) {
  return !db.exec(`SELECT 1 FROM ${source}_fts_pending LIMIT 1`).toArray().length;
}

export function backfillPostings(db: SqlStorage, source: Source, limit = 64): boolean {
  if (!initPostings(db, source)) return false;
  if (ready(db, source)) return true;
  const from = source === "memory_chunks"
    ? "SELECT c.rowid n,c.title||' '||coalesce(c.context,'')||' '||c.content body FROM memory_chunks c"
    : "SELECT p.rowid n,i.title||' '||p.text body FROM team_passages p JOIN space_items i ON i.id=p.id";
  const rowid = source === "memory_chunks" ? "c.rowid" : "p.rowid";
  const rows = db.exec<{ n:number; body:string }>(`${from} WHERE ${rowid} IN
    (SELECT id FROM ${source}_fts_pending ORDER BY id LIMIT ?)`, limit).toArray();
  for (const row of rows) indexPassage(db, source, row.n, row.body);
  return ready(db, source);
}

export function matchTerm(term: string) {
  return '"' + encoded(term) + '"';
}

export function lookup(db: SqlStorage, source: Source, query: string, mode: "any" | "exact" | "all" = "any") {
  if (!initPostings(db, source) || !ready(db, source)) return null;
  const words = terms(query).filter(t => mode !== "exact" || t.startsWith("=")).slice(0, 24);
  if (!words.length) return null;
  const idx = source + "_fts";
  return {sql: `SELECT rowid FROM ${idx} WHERE ${idx} MATCH ?`,
    bindings: [words.map(matchTerm).join(mode === "all" ? " AND " : " OR ")]};
}
