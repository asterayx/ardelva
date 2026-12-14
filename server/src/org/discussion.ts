import { activeFact } from "./factPolicy";
import { terms } from "../rag/lexical";
import { check } from "./spaceError";

type Ref = [id: string, revision: number, accessVersion?: number];
type Source = { id: string; rev: number; accessVersion: number; title: string; text: string };
const maxDependencies = 96;

// The discussion can have readers outside the room through a direct grant.
// If so, attach no room evidence. The candidate view includes only documents
// readable by every room member, even when the asking actor is an administrator.
export function initDiscussion(db: SqlStorage) {
  db.exec(`CREATE INDEX IF NOT EXISTS space_approval_record ON space_activity(item,rev) WHERE action='approve';
    CREATE INDEX IF NOT EXISTS space_memory_items ON space_items(space,modified) WHERE kind='memory' AND deleted=0;
    CREATE TABLE IF NOT EXISTS space_answer_refs(
      comment TEXT PRIMARY KEY, refs TEXT NOT NULL, chatVersion INTEGER NOT NULL
    );
    CREATE VIEW IF NOT EXISTS space_shared_sources_v2 AS
      SELECT i.id,i.space,i.rev,i.kind,i.title,i.modified,coalesce(a.version,0) accessVersion
      FROM space_items i LEFT JOIN document_access a ON a.item=i.id
      WHERE i.deleted=0 AND coalesce(a.inherit,1)=1
        AND (i.kind IN ('note','meeting') OR (i.kind='memory' AND ${activeFact}));
    CREATE VIEW IF NOT EXISTS space_visible_comments_v2 AS
      SELECT c.rowid AS cursor,c.* FROM space_comments c
      WHERE c.ai=0 OR EXISTS (
        SELECT 1 FROM space_answer_refs a JOIN space_items chat ON chat.id=c.item
        LEFT JOIN document_access ca ON ca.item=chat.id
        WHERE a.comment=c.id AND chat.kind='chat' AND a.chatVersion=coalesce(ca.version,0)
        AND NOT EXISTS (
          SELECT 1 FROM json_each(a.refs) ref
          WHERE NOT EXISTS (
            SELECT 1 FROM space_shared_sources_v2 s
            WHERE s.space=chat.space AND s.id=json_extract(ref.value,'$[0]')
              AND s.rev=json_extract(ref.value,'$[1]') AND s.accessVersion=json_extract(ref.value,'$[2]')
          )
        )
      );`);
  // Before revision-bound approval, deleting and restoring an approved item
  // retained its flag. Only an approval event on this very revision can attest it.
  // No source body, ID, audit event, or historical version is changed.
  db.exec(`UPDATE space_items SET extra=json_set(extra,'$.approved',json('false'),'$.reviewRequired',json('true'))
    WHERE kind='memory' AND deleted=0 AND json_extract(extra,'$.approved')=1
    AND NOT EXISTS (SELECT 1 FROM space_activity a WHERE a.item=space_items.id
      AND a.rev=space_items.rev AND a.action='approve')`);
}

function roomAudience(db: SqlStorage, chat: string) {
  return !db.exec("SELECT 1 FROM document_grants WHERE item=? LIMIT 1", chat).toArray().length;
}

function selectSources(db: SqlStorage, space: string, question: string, ids: unknown): Source[] {
  // Bounded results, deterministic ties. Keep the recent fallback for short
  // questions with no overlapping terms. No dependency on the enterprise index.
  const words = terms(question).slice(0, 16);
  const memories = db.exec<Source>(`SELECT i.id,i.rev,i.accessVersion,i.title,substr(v.text,1,3000) text
      FROM space_shared_sources_v2 i JOIN space_versions v ON v.item=i.id AND v.rev=i.rev
      WHERE i.space=? AND i.kind='memory'
      ORDER BY (SELECT coalesce(sum(CASE
        WHEN substr(w.value,1,1)='=' THEN 100*(instr(i.title||' '||substr(v.text,1,3000),substr(w.value,2))>0)
        ELSE 2*(instr(lower(i.title),w.value)>0)+(instr(lower(substr(v.text,1,3000)),w.value)>0)
      END),0) FROM json_each(?) w) DESC, i.modified DESC,i.id LIMIT 16`,
    space, JSON.stringify(words)).toArray();
  if (!Array.isArray(ids) || !ids.length) return memories;
  const explicit = db.exec<Source>(`SELECT i.id,i.rev,i.accessVersion,i.title,substr(v.text,1,3000) text
      FROM space_shared_sources_v2 i JOIN space_versions v ON v.item=i.id AND v.rev=i.rev
      WHERE i.space=? AND i.kind IN ('note','meeting') AND i.id IN (SELECT value FROM json_each(?))
      ORDER BY i.id LIMIT 5`, space, JSON.stringify(ids.slice(0,5))).toArray();
  return [...memories,...explicit];
}

export function discussionContext(db: SqlStorage, space: string, chat: string, question: string, ids: unknown) {
  const selected = roomAudience(db,chat) ? selectSources(db,space,question,ids) : [];
  // Preserve the two-element reference for the default (version 0) ACL.
  const dependencies = new Map<string,Ref>();
  const remember = (id:string, rev:number, acl = 0) => dependencies.set(id, acl ? [id,rev,acl] : [id,rev]);
  for (const s of selected) remember(s.id,s.rev,s.accessVersion);
  const recent = db.exec<{text:string; ai:number; refs:string | null}>(`
    SELECT c.text,c.ai,a.refs FROM space_visible_comments_v2 c
    LEFT JOIN space_answer_refs a ON a.comment=c.id
    WHERE c.item=? ORDER BY c.cursor DESC LIMIT 12`, chat);
  const thread = [];
  for (const {text,ai,refs} of recent) {
    // Never forward an AI turn without carrying the complete dependency set.
    const inherited: Ref[] = ai ? JSON.parse(refs!) : [];
    if (dependencies.size + inherited.filter(([id])=>!dependencies.has(id)).length > maxDependencies) continue;
    for (const ref of inherited) remember(...ref);
    thread.push({text,ai});
  }
  return {
    thread: thread.reverse(),
    sources: selected.map(({title,text}) => ({title,text})),
    sourceRevisions: [...dependencies.values()],
  };
}

// Called only by the internal answer route, in the same transaction as the
// comment insert. Store ACL generations too, so revoking then regranting a
// document does not silently make previously withdrawn answers reappear.
export function verifyDiscussion(db: SqlStorage, space: string, chat: string, refs: unknown) {
  check(Array.isArray(refs) && refs.length <= maxDependencies);
  const current = db.exec<{id:string; rev:number; accessVersion:number}>(`
    SELECT i.id,i.rev,i.accessVersion FROM json_each(?) r JOIN space_shared_sources_v2 i
    ON i.id=json_extract(r.value,'$[0]') AND i.rev=json_extract(r.value,'$[1]')
      AND i.accessVersion=coalesce(json_extract(r.value,'$[2]'),0)
    WHERE i.space=?`, JSON.stringify(refs),space).toArray();
  check(current.length === refs.length && (!refs.length || roomAudience(db,chat)),
    "知识或权限已更改，请重新提问",409);
  return JSON.stringify(current.map(s=>[s.id,s.rev,s.accessVersion]));
}
