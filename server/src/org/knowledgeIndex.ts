import { available, DOCUMENT_VECTORS, initBudget, TEAM_DOCUMENT_VECTORS, vectorParts } from "../rag/budget";
import { EmbeddingClient, VectorMath } from "../memory/retrieval";
import { initPostings, indexPassage } from "../rag/postings";
import { check } from "./spaceError";
import { activeFact } from "./factPolicy";
import type { ServiceConfig } from "../types";
import type { KnowledgeIndexStatus } from "./model";
import type { SpaceSearchStats } from "./spaceTypes";

const includeFacts = (predicate: string) => `i.deleted=0 AND i.title NOT LIKE '模板/%' AND i.title NOT LIKE '技能/%' AND (i.rev>1 OR coalesce(json_extract(i.extra,'$.home'),0)=0) AND (i.kind IN ('note','meeting','task') OR (i.kind='table' AND json_extract(i.extra,'$.directory') IN ('people','departments')) OR (i.kind='memory' AND ${predicate}))`;
export const eligible=includeFacts(activeFact);
const due="json_extract(i.extra,'$.effectiveFrom')";
const future=`FROM space_items i JOIN spaces s ON s.id=i.space WHERE s.archived=0
  AND i.kind='memory' AND ${includeFacts(`json_extract(i.extra,'$.approved')=1
    AND coalesce(json_extract(i.extra,'$.approvedRev'),i.rev)=i.rev
    AND ${due}>round(unixepoch('now','subsec')*1000)
    AND coalesce(json_extract(i.extra,'$.effectiveUntil'),9007199254740991)>${due}`)}`;

// A sealed item with no explicit readers stays out of the background provider.
// Authorized readers can still find it via the ACL-filtered lexical path.
export const automatic = `NOT EXISTS (SELECT 1 FROM document_access a WHERE a.item=i.id AND a.inherit=0
  AND NOT EXISTS (SELECT 1 FROM document_grants g WHERE g.item=i.id))`;
const corpus = `FROM space_items i JOIN spaces s ON s.id=i.space WHERE s.archived=0 AND ${eligible} AND ${automatic}`;
export const signatureFor=(cfg:ServiceConfig)=>JSON.stringify([cfg.id,cfg.baseURL,cfg.model,cfg.dimensions]);
const limit=32;
const maxAttempts=4;

// Each revision and its queue entry commit in the same SQLite transaction.
// Old revisions never match retrieval. Retain them only until diffing the text.
export function initKnowledge(db:SqlStorage) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_passages(id TEXT,rev INTEGER,part INTEGER,text TEXT,signature TEXT,vector BLOB,PRIMARY KEY(id,part));
    CREATE TABLE IF NOT EXISTS team_index_jobs(id TEXT PRIMARY KEY,due INTEGER DEFAULT 0,attempts INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS team_due ON team_index_jobs(due);
    CREATE TABLE IF NOT EXISTS team_index_state(singleton INTEGER PRIMARY KEY,signature TEXT,epoch INTEGER DEFAULT 0,updated INTEGER);
    INSERT OR IGNORE INTO team_index_state(singleton) VALUES(1);
    DROP TRIGGER IF EXISTS team_evict;
    CREATE TRIGGER IF NOT EXISTS team_add AFTER INSERT ON space_items BEGIN
      INSERT OR REPLACE INTO team_index_jobs(id) VALUES(NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS team_change AFTER UPDATE OF deleted,rev,title,extra,kind,space ON space_items BEGIN
      DELETE FROM team_passages WHERE id=NEW.id AND (NEW.deleted<>0 OR NEW.title<>OLD.title);
      INSERT OR REPLACE INTO team_index_jobs(id) VALUES(NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS team_remove AFTER DELETE ON space_items BEGIN
      DELETE FROM team_passages WHERE id=OLD.id;
      DELETE FROM team_index_jobs WHERE id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS team_archive AFTER UPDATE OF archived ON spaces BEGIN
      INSERT OR REPLACE INTO team_index_jobs(id) SELECT id FROM space_items WHERE space=NEW.id;
    END;`);
  // The lexical queue is independent of provider configuration. Revisions
  // that have not been chunked can be found without visiting all documents.
  db.exec(`CREATE TABLE IF NOT EXISTS team_text_missing(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS team_text_schema(version INTEGER PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS team_text_insert AFTER INSERT ON space_items BEGIN
      INSERT OR IGNORE INTO team_text_missing VALUES(NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS team_text_update AFTER UPDATE OF rev,title ON space_items BEGIN
      INSERT OR IGNORE INTO team_text_missing VALUES(NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS team_text_remove AFTER DELETE ON space_items BEGIN
      DELETE FROM team_text_missing WHERE id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS team_text_evicted AFTER DELETE ON team_passages
    WHEN OLD.part=0 AND EXISTS(SELECT 1 FROM space_items WHERE id=OLD.id) BEGIN
      INSERT OR IGNORE INTO team_text_missing VALUES(OLD.id);
    END;`);
  if (!db.exec("SELECT 1 FROM team_text_schema WHERE version=1").toArray().length) {
    db.exec(`INSERT OR IGNORE INTO team_text_missing
      SELECT i.id FROM space_items i WHERE NOT EXISTS
        (SELECT 1 FROM team_passages p WHERE p.id=i.id AND p.rev=i.rev AND p.part=0)`);
    db.exec("INSERT INTO team_text_schema VALUES(1)");
  }
  initBudget(db, "team_passages");
  if (!db.exec("SELECT 1 FROM team_text_schema WHERE version=2").toArray().length) {
    db.exec("INSERT OR IGNORE INTO team_text_missing SELECT id FROM team_passages WHERE part=?", DOCUMENT_VECTORS);
    db.exec("INSERT OR IGNORE INTO team_index_jobs(id) SELECT id FROM team_passages WHERE part=?", DOCUMENT_VECTORS);
    db.exec("INSERT INTO team_text_schema VALUES(2)");
  }
  initGeneration(db);
  initPostings(db,"team_passages");
  for(const table of ["document_access","document_grants"]) {
    for(const op of ["INSERT","UPDATE","DELETE"]){
      db.exec(`CREATE TRIGGER IF NOT EXISTS team_recheck_${table}_${op} AFTER ${op} ON ${table} BEGIN
        INSERT OR REPLACE INTO team_index_jobs(id) VALUES(${op==="DELETE"?"OLD":"NEW"}.item);
      END;`);
    }
  }
}

export function materialize(db:SqlStorage,id:string,rev:number,body:string){
  const chunks=[];
  for(let i=0;i<Math.max(1,body.length);i+=1100) {
    const start = /[\uDC00-\uDFFF]/.test(body[i]) ? i - 1 : i;
    const end = /[\uDC00-\uDFFF]/.test(body[i+1250]) ? i + 1251 : i + 1250;
    chunks.push(body.slice(start, end));
  }
  const prior = db.exec<{n:number}>("SELECT count(*) n FROM team_passages WHERE id=? AND dense=1",id).one().n;
  const item=db.exec<{title:string;shared:number}>(
    `SELECT i.title,${automatic} shared FROM space_items i WHERE i.id=? AND i.rev=?`,id,rev).one();
  const selected = vectorParts(chunks, item.shared ? available(db,"team_passages",TEAM_DOCUMENT_VECTORS,prior) : 0);
  db.exec(`INSERT INTO team_passages(id,rev,part,text,dense)
    SELECT ?,?,key,value,key IN (SELECT value FROM json_each(?)) FROM json_each(?) WHERE 1
    ON CONFLICT(id,part) DO UPDATE SET rev=excluded.rev,text=excluded.text,dense=excluded.dense,
    signature=CASE WHEN excluded.dense=1 AND text=excluded.text THEN signature END,
    vector=CASE WHEN excluded.dense=1 AND text=excluded.text THEN vector END`,
    id,rev,JSON.stringify([...selected]),JSON.stringify(chunks));
  db.exec("DELETE FROM team_passages WHERE id=? AND part>=?",id,chunks.length);
  if(initPostings(db,"team_passages")){
    for(const row of db.exec<{n:number;part:number}>(
      "SELECT rowid n,part FROM team_passages WHERE id=? AND rev=?",id,rev).toArray()) {
      indexPassage(db,"team_passages",row.n,item.title+" "+chunks[row.part]);
    }
  }
  db.exec("DELETE FROM team_text_missing WHERE id=?",id);
}

type Job={id:string;rev:number;title:string};
type Piece={id:string;rev:number;title:string;part:number;text:string};
type Store=Pick<DurableObjectStorage,"transactionSync"|"sql">;

export class KnowledgeIndex {
  private running=false;
  private readonly db:SqlStorage;
  constructor(private storage:Store,private service:()=>ServiceConfig|null,private secret:(key:string)=>Promise<string>) {
    this.db=storage.sql;
    initKnowledge(this.db);
    storage.transactionSync(()=>this.configure());
  }

  // Run in the same transaction as any service change or explicit rebuild.
  configure(rebuild=false) {
    const cfg=this.service();
    const signature=cfg?signatureFor(cfg):"";
    const old=this.db.exec<{signature:string|null}>("SELECT signature FROM team_index_state").one().signature;
    if(!rebuild && old===signature)return;
    this.db.exec("UPDATE team_index_state SET signature=?,epoch=epoch+1,updated=NULL",signature);
    if(rebuild)this.db.exec("UPDATE team_passages SET vector=NULL,signature=NULL");
    this.db.exec("DELETE FROM team_index_jobs");
    this.db.exec(`INSERT INTO team_index_jobs(id) SELECT i.id ${corpus}`);
    this.db.exec(`INSERT OR IGNORE INTO team_index_jobs(id,due) SELECT i.id,${due} ${future} AND ${automatic}`);
  }

  retry(){
    this.db.exec("UPDATE team_index_jobs SET attempts=0,due=0 WHERE attempts>0");
  }

  next(){
    if(this.running)return null;
    return this.db.exec<{at:number|null}>(`SELECT min(due) at FROM team_index_jobs
      WHERE due>=0 AND (SELECT signature FROM team_index_state)<>''`).one().at;
  }

  status():KnowledgeIndexStatus {
    const cfg=this.service();
    const {updated}=this.db.exec<{updated:number|null}>("SELECT updated FROM team_index_state").one();
    const {total,failed,pending,lexical}=this.db.exec<{total:number;failed:number;pending:number;lexical:number}>(`
      WITH docs AS (SELECT ${automatic} AND NOT EXISTS (
        SELECT 1 FROM team_passages p WHERE p.id=i.id AND p.rev=i.rev AND p.part=0 AND p.dense=0
      ) AS shared,j.due FROM space_items i
        JOIN spaces s ON s.id=i.space LEFT JOIN team_index_jobs j ON j.id=i.id
        WHERE s.archived=0 AND ${eligible})
      SELECT count(*) FILTER(WHERE shared) total,count(*) FILTER(WHERE NOT shared) lexical,
        count(*) FILTER(WHERE shared AND due<0) failed,count(*) FILTER(WHERE shared AND due>=0) pending FROM docs`).one();
    return {total,ready:cfg?total-pending-failed:0,failed,pending:cfg?pending:total,lexical,updated,
      model:cfg?.model??null,running:this.running};
  }

  spaceStatus(space: string, denied: string[], rerank: boolean): SpaceSearchStats {
    const cfg = this.service();
    const deniedJson = JSON.stringify(denied);
    const { total, failed, pending, lexical } = this.db.exec<{ total: number; failed: number; pending: number; lexical: number }>(`
      WITH docs AS (SELECT ${automatic} AND NOT EXISTS (
        SELECT 1 FROM team_passages p WHERE p.id=i.id AND p.rev=i.rev AND p.part=0 AND p.dense=0
      ) AS shared, j.due FROM space_items i
        JOIN spaces s ON s.id=i.space LEFT JOIN team_index_jobs j ON j.id=i.id
        WHERE i.space=? AND s.archived=0 AND ${eligible} AND i.id NOT IN (SELECT value FROM json_each(?)))
      SELECT count(*) FILTER(WHERE shared) total, count(*) FILTER(WHERE NOT shared) lexical,
        count(*) FILTER(WHERE shared AND due<0) failed, count(*) FILTER(WHERE shared AND due>=0) pending FROM docs`,
      space, deniedJson).one();
    const { passages } = this.db.exec<{ passages: number }>(`
      SELECT count(*) passages FROM team_passages p
        JOIN space_items i ON i.id=p.id AND i.rev=p.rev
        JOIN spaces s ON s.id=i.space
        WHERE i.space=? AND s.archived=0 AND ${eligible} AND i.id NOT IN (SELECT value FROM json_each(?))`,
      space, deniedJson).one();
    return {
      eligible: total + lexical,
      ready: cfg ? Math.max(0, total - pending - failed) : 0,
      pending: cfg ? pending : total,
      failed,
      lexical,
      passages,
      vectorModel: !!cfg,
      rerank,
      indexed: true,
      running: this.running,
    };
  }

  private take(signature:string) {
    const pieces:Piece[]=[];
    const jobs=this.db.exec<{id:string;attempts:number}>(`SELECT id,attempts FROM team_index_jobs
      WHERE due BETWEEN 0 AND ? ORDER BY due,rowid LIMIT ?`,Date.now(),limit).toArray();
    for(const job of jobs){
      if(pieces.length===limit || (job.attempts && pieces.length))break;
      const doc=this.db.exec<Job>(`SELECT i.id,i.rev,i.title ${corpus} AND i.id=?`,job.id).toArray()[0];
      if(!doc){
        // New approvals and ACL changes enqueue at zero. Preserve the alarm
        // for a future effective date without disclosing anything early.
        const scheduled=this.db.exec<{at:number}>(`SELECT ${due} at ${future} AND ${automatic} AND i.id=?`,job.id).toArray()[0];
        if(scheduled){
          this.db.exec("UPDATE team_index_jobs SET due=? WHERE id=?",scheduled.at,job.id);
          continue;
        }
        this.db.exec("DELETE FROM team_passages WHERE id=?",job.id);
        this.db.exec("DELETE FROM team_index_jobs WHERE id=?",job.id);
        continue;
      }
      if(!this.db.exec("SELECT 1 FROM team_passages WHERE id=? AND rev=? AND part=0 AND dense=1 AND id NOT IN (SELECT id FROM team_text_missing) LIMIT 1",doc.id,doc.rev).toArray().length){
        const body=this.db.exec<{text:string}>("SELECT text FROM space_versions WHERE item=? AND rev=?",doc.id,doc.rev).one();
        materialize(this.db,doc.id,doc.rev,body.text);
      }
      const rows=this.db.exec<Piece>(`SELECT id,rev,? title,part,text FROM team_passages WHERE id=? AND rev=?
        AND dense=1 AND (vector IS NULL OR signature IS NOT ?) ORDER BY part LIMIT ?`,doc.title,doc.id,doc.rev,signature,limit-pieces.length).toArray();
      if(!rows.length)this.db.exec("DELETE FROM team_index_jobs WHERE id=?",job.id);
      pieces.push(...rows);
      // Retry documents separately so one bad input cannot exhaust the others.
      if(job.attempts && pieces.length)break;
    }
    return pieces;
  }

  async run(){
    const due=this.next();
    if(due===null || due>Date.now())return;
    const cfg=this.service();
    if(!cfg)return;
    this.running=true;
    try{
      const {epoch}=this.db.exec<{epoch:number}>("SELECT epoch FROM team_index_state").one();
      const signature=signatureFor(cfg);
      const current=()=>this.db.exec("SELECT 1 FROM team_index_state WHERE epoch=? AND signature=?",epoch,signature).toArray().length>0;
      const key=await this.secret("service."+cfg.id).catch(()=>null);
      if(!current())return;
      const pieces=this.storage.transactionSync(()=>this.take(signature));
      if(!pieces.length)return;
      let vectors:Float32Array[]|undefined;
      try{
        if(key===null)throw Error("无法读取向量服务密钥");
        const verify=()=>{
          if(!current() || pieces.some(p=>!this.db.exec(`SELECT 1 ${corpus} AND i.id=? AND i.rev=? AND i.title=?`,
            p.id,p.rev,p.title).toArray().length))throw Error("索引来源已变化");
        };
        const result=await new EmbeddingClient(cfg,key).embed(pieces.map(d=>d.title+"\n"+d.text),
          false,AbortSignal.timeout(30000),verify);
        if(result.length!==pieces.length || result.some(v=>!v.length || !v.some(x=>x!==0) || !v.every(Number.isFinite) || v.length!==result[0].length))
          throw Error("无效向量");
        vectors=result;
      }catch{/* Persist retry state only. No prompts, provider errors or credentials in status. */}
      if(!current())return;
      this.storage.transactionSync(()=>{
        const valid=new Set<string>();
        for(const p of pieces){
          if(!valid.has(p.id) && this.db.exec(`SELECT 1 ${corpus} AND i.id=? AND i.rev=? AND i.title=?`,p.id,p.rev,p.title).toArray().length)
            valid.add(p.id);
        }
        if(vectors){
          vectors.forEach((v,i)=>{
            const p=pieces[i];
            if(valid.has(p.id))this.db.exec("UPDATE team_passages SET signature=?, vector=? WHERE dense=1 AND id=? AND rev=? AND part=?",
              signature,VectorMath.toBlob(v),p.id,p.rev,p.part);
          });
          for(const id of valid){
            this.db.exec(`DELETE FROM team_index_jobs WHERE id=? AND NOT EXISTS (
              SELECT 1 FROM team_passages WHERE id=? AND dense=1 AND (vector IS NULL OR signature IS NOT ?))`,id,id,signature);
            this.db.exec("UPDATE team_index_jobs SET attempts=0,due=? WHERE id=?",Date.now(),id);
          }
          if(valid.size)this.db.exec("UPDATE team_index_state SET updated=?",Date.now());
        }else{
          for(const id of valid)this.db.exec(`UPDATE team_index_jobs SET attempts=attempts+1,
             due=CASE WHEN attempts+1>=? THEN -1 ELSE ?+5000*(1<<attempts) END WHERE id=?`,maxAttempts,Date.now(),id);
        }
      });
    }finally{this.running=false;}
  }
}

export function liveSpaceSearchStats(db: SqlStorage, space: string, denied: string[], rerank: boolean): SpaceSearchStats {
  const { eligible: count } = db.exec<{ eligible: number }>(`
    SELECT count(*) eligible FROM space_items i JOIN spaces s ON s.id=i.space
    WHERE i.space=? AND s.archived=0 AND ${eligible} AND i.id NOT IN (SELECT value FROM json_each(?))`,
    space, JSON.stringify(denied)).one();
  return {
    eligible: count,
    ready: 0,
    pending: 0,
    failed: 0,
    lexical: count,
    passages: 0,
    vectorModel: false,
    rerank,
    indexed: false,
  };
}

// Derived index generations are local to the Org. Treat 0 as unversioned
// (legacy read-only snapshots only). Optional ACL tables vary by deployment.
const clock="round(unixepoch('now','subsec')*1000)";
function tables(db:SqlStorage) {
  return new Set(db.exec<{name:string}>("SELECT name FROM sqlite_schema WHERE type='table'").toArray().map(t=>t.name));
}
const installed=new WeakSet<SqlStorage>();
const stamped=new WeakSet<SqlStorage>();
function initGeneration(db:SqlStorage){
  db.exec(`CREATE TABLE IF NOT EXISTS team_generation (
      singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL, deadline INTEGER, cursor INTEGER);
    CREATE TABLE IF NOT EXISTS team_placement (n INTEGER PRIMARY KEY,room TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS team_by_room ON team_placement(room);
    CREATE INDEX IF NOT EXISTS team_effective_from ON space_items(json_extract(extra,'$.effectiveFrom')) WHERE kind='memory';
    CREATE INDEX IF NOT EXISTS team_effective_until ON space_items(json_extract(extra,'$.effectiveUntil')) WHERE kind='memory';
    CREATE TRIGGER IF NOT EXISTS team_place AFTER INSERT ON team_passages BEGIN
      INSERT OR REPLACE INTO team_placement SELECT NEW.rowid,space FROM space_items WHERE id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS team_unplace AFTER DELETE ON team_passages BEGIN
      DELETE FROM team_placement WHERE n=OLD.rowid;
    END;
    CREATE TRIGGER IF NOT EXISTS team_move AFTER UPDATE OF space ON space_items WHEN OLD.space<>NEW.space BEGIN
      UPDATE team_placement SET room=NEW.space WHERE n IN (SELECT rowid FROM team_passages WHERE id=NEW.id);
    END;
    INSERT OR IGNORE INTO team_generation(singleton,version,deadline,cursor) VALUES(1,1,0,
      CASE WHEN EXISTS(SELECT 1 FROM team_passages) THEN 0 END);`);
  // Keep team_generation at four fields: earlier workers insert by
  // position. The separate nonce is replaced within the same transaction,
  // including writes by downgraded workers. Numeric versions alone can be
  // reused after rollback. Reading or filling the cache writes nothing.
  db.exec(`CREATE TABLE IF NOT EXISTS team_metadata_epoch(singleton INTEGER PRIMARY KEY,nonce TEXT NOT NULL);
    INSERT OR IGNORE INTO team_metadata_epoch VALUES(1,hex(randomblob(16)));
    CREATE TRIGGER IF NOT EXISTS team_metadata_change AFTER UPDATE OF version ON team_generation BEGIN
      UPDATE team_metadata_epoch SET nonce=hex(randomblob(16)) WHERE singleton=1;
    END;`);
  // Repair pre-release snapshots that briefly put nonce in the main table.
  const inline=db.exec<{name:string}>("PRAGMA table_info(team_generation)").toArray().some(c=>c.name==="nonce");
  const existing=tables(db);
  for(const table of ["team_passages","space_items","spaces","space_grants","space_categories",
    "team_tree","groups","members","group_members","document_access","document_grants"]){
    if(!existing.has(table))continue;
    for(const op of ["INSERT","UPDATE","DELETE"]){
      const name=`team_epoch_${table}_${op}`;
      // Profile sync does not affect the index. Retain invalidation for
      // identity, tenure, role and membership changes, including upgrades.
      const membership=table==="members" && op==="UPDATE";
      const event=membership ? "UPDATE OF user_id,role,status,joined,member_epoch" : op;
      if(inline || (membership && db.exec("SELECT 1 FROM sqlite_schema WHERE name=? AND sql NOT LIKE '%UPDATE OF %'",name).toArray().length))
        db.exec("DROP TRIGGER IF EXISTS "+name);
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON ${table} BEGIN
        UPDATE team_generation SET version=version+1${table==="space_items"?",deadline=0":""} WHERE singleton=1;
      END;`);
    }
  }
  if(inline)db.exec("ALTER TABLE team_generation DROP COLUMN nonce");
  installed.add(db);
  stamped.add(db);
}

// Invalid or uninitialized clocks are cache misses. Rechecking a boundary
// via indexGeneration changes the version even without a corpus mutation.
export function metadataStamp(db:SqlStorage) {
  if(!stamped.has(db))return;
  const row=db.exec<{nonce:string;version:number}>(`SELECT nonce,version FROM team_generation
    JOIN team_metadata_epoch USING(singleton)
    WHERE singleton=1 AND (deadline IS NULL OR deadline>${clock})`).toArray()[0];
  return row && row.nonce+":"+row.version;
}

function versioned(db:SqlStorage) {
  if(installed.has(db))return true;
  if(!tables(db).has("team_generation"))return false;
  installed.add(db);
  return true;
}

export function indexGeneration(db:SqlStorage):number {
  if(!versioned(db))return 0;
  const state=()=>db.exec<{version:number;expired:number}>(`SELECT version,
    deadline<=${clock} expired FROM team_generation WHERE singleton=1`).one();
  const value=state();
  if(!value.expired)return value.version;
  // Two indexed range probes. Consume all simultaneous/elapsed boundaries
  // once and schedule the next one using the same SQLite statement clock.
  const boundary=(key:string)=>`SELECT min(json_extract(extra,'$.${key}')) at FROM space_items
    WHERE kind='memory' AND json_extract(extra,'$.${key}')>${clock}`;
  db.exec(`UPDATE team_generation SET version=version+1,deadline=(SELECT min(at) FROM (
    ${boundary("effectiveFrom")} UNION ALL ${boundary("effectiveUntil")}))
    WHERE singleton=1 AND deadline<=${clock}`);
  return state().version;
}

// Internal shard build only. The request actor's ACL is enforced separately
// before ranking by the provider and again by the Org before any hydration.
export function shardPage(db:SqlStorage,room:string,signature:string,after:number,limit:number) {
  check(Number.isSafeInteger(after)&&after>=0 && Number.isSafeInteger(limit)&&limit>0);
  let byRoom=false;
  if(versioned(db)){
    const {cursor}=db.exec<{cursor:number|null}>("SELECT cursor FROM team_generation WHERE singleton=1").one();
    if(cursor!==null){
      // Resumable upgrade. A partial placement map must not filter reads.
      db.exec(`INSERT OR REPLACE INTO team_placement
        SELECT p.rowid,i.space FROM team_passages p CROSS JOIN space_items i ON i.id=p.id
        WHERE p.rowid>? ORDER BY p.rowid LIMIT 2048`,cursor);
      db.exec(`UPDATE team_generation SET cursor=(SELECT max(n) FROM
        (SELECT rowid n FROM team_passages WHERE rowid>? ORDER BY rowid LIMIT 2048))`,cursor);
    }else byRoom=true;
  }
  const scan=byRoom?"team_placement a CROSS JOIN team_passages p ON p.rowid=a.n":"team_passages p";
  const filter=byRoom?"a.room=? AND a.n>?":"p.rowid>?";
  const page=db.exec<{rowid:number;id:string;rev:number;part:number;vector:ArrayBuffer;until:number}>(
    `SELECT p.rowid AS rowid,p.id,p.rev,p.part,CASE WHEN p.signature=? THEN p.vector END vector,
      CASE WHEN i.kind='memory' THEN coalesce(json_extract(i.extra,'$.effectiveUntil'),0) ELSE 0 END until
      FROM ${scan} CROSS JOIN space_items i ON i.id=p.id AND i.rev=p.rev CROSS JOIN spaces s ON s.id=i.space
      WHERE ${filter} AND p.dense=1 AND i.space=? AND s.archived=0 AND ${eligible} AND ${automatic}
      ORDER BY ${byRoom?"a.n":"p.rowid"} LIMIT ?`,
    signature,...(byRoom?[room]:[]),after,room,limit).toArray();
  const rows=page.filter(p=>p.vector?.byteLength);
  return {rows,missing:rows.length!==page.length};
}
