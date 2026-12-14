// Synthetic cold-start experiment only. SQLite owns the source and mutation
// log. A synchronous digest supplied by the isolated adapter avoids yielding
// between checking the current log witness and selecting/refining candidates.
export interface SnapshotConfig {
  owner: string;
  digest: (bytes:Uint8Array) => string;
}
export interface SnapshotKey extends SnapshotConfig {
  signature: string;
  cursor: number;
  nonce: string;
  rows: number; // Table size only bounds allocation. A different count is encoded.
}

const FORMAT = "qwen-1024-packed4-block16-page256-v1";
const PAGE_SIZE = 256;
const MAX_PAGE_BYTES = 160 * 1024;
const MAX_AGE = 30 * 60 * 1000;

function install(sql:SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS memory_index_snapshot(
    id INTEGER PRIMARY KEY CHECK(id=1), slots INTEGER NOT NULL, created INTEGER NOT NULL, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_index_pages(page INTEGER PRIMARY KEY, data BLOB NOT NULL);
    CREATE TRIGGER IF NOT EXISTS memory_index_expire AFTER INSERT ON memory_vector_changes BEGIN
      DELETE FROM memory_index_snapshot;
      DELETE FROM memory_index_pages;
    END;`);
}

// Also used to force a genuine rebuild during the scheduled maintenance probe.
// This only removes the derived copy. A fresh reader discards the in-memory LRU.
export function clearIndexSnapshot(sql:SqlStorage) {
  if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_index_snapshot'").toArray().length)
    return;
  sql.exec("DELETE FROM memory_index_snapshot");
  sql.exec("DELETE FROM memory_index_pages");
}

function checksum(key:SnapshotKey, data:Uint8Array) {
  const hash=key.digest(data);
  if (typeof hash!=="string" || !/^[a-f0-9]{64}$/.test(hash)) throw Error("invalid snapshot digest");
  return hash;
}

function manifest(key:SnapshotKey, slots:number, created:number, hashes:string[]) {
  const bytes=new TextEncoder().encode(JSON.stringify([FORMAT,key.owner,key.signature,
    key.cursor,key.nonce,key.rows,slots,created,hashes]));
  return checksum(key,bytes);
}

function valid(key:SnapshotKey, slots:number) {
  return !!key.owner && key.owner.length<=256 && key.signature.length<=4096 &&
    Number.isSafeInteger(key.cursor) && key.cursor>=0 && /^[0-9a-f]{32}$/i.test(key.nonce) &&
    Number.isSafeInteger(slots) && slots>0 && slots<=key.rows && key.rows<=50_000;
}

// Only the as-yet unpublished Index may receive these bytes. If any check
// fails, discard that entire instance before streaming authoritative rows.
export function readSnapshot(sql:SqlStorage, key:SnapshotKey,
    read:(page:number, count:number, bytes:Uint8Array)=>boolean):number {
  try {
    install(sql);
    const head=sql.exec<{slots:number;created:number;digest:string}>(`
      SELECT slots,created,digest FROM memory_index_snapshot WHERE id=1
        AND typeof(slots)='integer' AND typeof(created)='integer' AND length(digest)=64`).toArray()[0];
    if (!head || !valid(key,head.slots)) return 0;
    const age=Date.now()-head.created;
    if (!Number.isSafeInteger(head.created) || age<0 || age>=MAX_AGE) return 0;
    const pages=Math.ceil(head.slots/PAGE_SIZE);
    if (sql.exec<{n:number}>("SELECT count(*) n FROM memory_index_pages").one().n!==pages) return 0;
    const hashes:string[]=[];
    for (let i=0;i<pages;i++) {
      const row=sql.exec<{data:ArrayBuffer}>(`SELECT data FROM memory_index_pages
        WHERE page=? AND typeof(data)='blob' AND length(data) BETWEEN 1 AND ?`,i,MAX_PAGE_BYTES).toArray()[0];
      if (!row) return 0;
      const bytes=new Uint8Array(row.data);
      hashes.push(checksum(key,bytes));
      if (!read(i,Math.min(PAGE_SIZE,head.slots-i*PAGE_SIZE),bytes)) return 0;
    }
    return manifest(key,head.slots,head.created,hashes)===head.digest ? head.slots : 0;
  } catch {
    return 0;
  }
}

// The manifest is the commit marker. A failure cannot publish a partial page
// set. The next read rejects missing, reordered or altered pages.
export function writeSnapshot(sql:SqlStorage,key:SnapshotKey,slots:number,
    encode:(page:number,count:number)=>Uint8Array) {
  if (!valid(key,slots)) return;
  try {
    clearIndexSnapshot(sql);
    const hashes:string[]=[];
    for (let i=0;i*PAGE_SIZE<slots;i++) {
      const data=encode(i,Math.min(PAGE_SIZE,slots-i*PAGE_SIZE));
      if (data.byteLength>MAX_PAGE_BYTES) throw Error("oversized snapshot page");
      hashes.push(checksum(key,data));
      sql.exec("INSERT INTO memory_index_pages(page,data) VALUES (?,?)",i,data.buffer);
    }
    const created=Date.now();
    sql.exec("INSERT INTO memory_index_snapshot(id,slots,created,digest) VALUES (1,?,?,?)",
      slots,created,manifest(key,slots,created,hashes));
  } catch {
    // A broken cache must not turn the underlying successful scan into a miss.
    try { clearIndexSnapshot(sql); } catch { /* no usable manifest */ }
  }
}
