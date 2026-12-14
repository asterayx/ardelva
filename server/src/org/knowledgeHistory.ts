import type { KnowledgeTurn, KnowledgeContext } from "./knowledgeHistoryTypes";
export type { KnowledgeTurn, KnowledgeContext } from "./knowledgeHistoryTypes";

// Lives in the user's Durable Object, never in the shared organization database.
// One row per interaction avoids truncating the archive to the model context window.
export class KnowledgeHistory {
  constructor(private db: SqlStorage) {
    db.exec(`CREATE TABLE IF NOT EXISTS knowledge_history (
      id TEXT PRIMARY KEY, org TEXT NOT NULL, room TEXT NOT NULL,
      session TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL, context TEXT
    )`);
    db.exec("CREATE INDEX IF NOT EXISTS knowledge_history_room ON knowledge_history(org,room,created)");
  }
  start(org: string, room: string, turn: KnowledgeTurn) {
    this.db.exec("INSERT INTO knowledge_history VALUES(?,?,?,?,?,?,NULL)",
      turn.id, org, room, turn.session, turn.created, JSON.stringify(turn));
  }
  finish(id: string, turn: KnowledgeTurn, context?: KnowledgeContext) {
    this.db.exec("UPDATE knowledge_history SET data=?,context=? WHERE id=?",
      JSON.stringify(turn), context ? JSON.stringify(context) : null, id);
  }
  previous(org: string, room: string, id: string) {
    const row = this.db.exec<{session: string; context: string | null}>(
      "SELECT session,context FROM knowledge_history WHERE org=? AND room=? AND id=?", org, room, id).toArray()[0];
    return row?.context ? {session: row.session, context: JSON.parse(row.context) as KnowledgeContext} : undefined;
  }
  list(org: string, room: string, before = Number.MAX_SAFE_INTEGER) {
    const rows = this.db.exec<{data: string; cursor: number}>(
      "SELECT data,rowid AS cursor FROM knowledge_history WHERE org=? AND room=? AND rowid<? ORDER BY rowid DESC LIMIT 100",
      org, room, before).toArray();
    return {turns: rows.map(row => JSON.parse(row.data) as KnowledgeTurn),
      before: rows.length === 100 ? rows.at(-1)!.cursor : null};
  }
}
