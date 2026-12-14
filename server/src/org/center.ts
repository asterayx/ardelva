// Organization-only aggregates. Never read personal UserAgent stores.
export function dashboard(db: SqlStorage, days: number) {
  const since = Date.now() - days * 86400000;
  const month = new Date().toISOString().slice(0,7);
  const n = (q:string,...a:(string|number)[]) => db.exec<{n:number}>(q,...a).one().n;
  const rooms = db.exec(`SELECT s.id,s.name,s.owner,coalesce(c.category,'department') category,
    count(i.id) items,coalesce(sum(i.modified>=?),0) changed,max(i.modified) updated
    FROM spaces s LEFT JOIN space_categories c ON s.id=c.space
    LEFT JOIN space_items i ON s.id=i.space AND i.deleted=0
    WHERE s.archived=0 GROUP BY s.id ORDER BY updated DESC`,since).toArray();
  const kinds = db.exec(`SELECT CASE i.kind WHEN 'table' THEN 'table' WHEN 'file' THEN 'attachment' ELSE 'markdown' END kind,
    count(*) n FROM space_items i JOIN spaces s ON s.id=i.space
    WHERE s.archived=0 AND i.deleted=0 GROUP BY 1`).toArray();
  return {
    rooms,kinds,month,
    active:n("SELECT count(DISTINCT actor) n FROM audit WHERE at>=? AND actor IN (SELECT user_id FROM members WHERE status='active')",since),
    shares:n("SELECT count(*) n FROM shared_content"),
    files:n("SELECT coalesce(sum(CASE WHEN part=-1 THEN cast(data AS INTEGER) ELSE length(data) END),0) n FROM space_files"),
    pending:n("SELECT count(*) n FROM space_pending"),
    comments:n("SELECT count(*) n FROM space_visible_comments_v2 WHERE created>=?",since),
    overdue:n(`SELECT count(*) n FROM space_items i JOIN spaces s ON i.space=s.id WHERE i.kind='task'
      AND i.deleted=0 AND s.archived=0 AND coalesce(json_extract(i.extra,'$.done'),0)=0
      AND json_extract(i.extra,'$.due')<>'' AND json_extract(i.extra,'$.due')<?`,new Date().toISOString().slice(0,10)),
    quota:n("SELECT coalesce((SELECT cast(value AS INTEGER) FROM kv WHERE key='monthlyLimit'),0) n"),
    used:n("SELECT coalesce(sum(attempts),0) n FROM team_metrics WHERE day LIKE ?",month+"%"),
    health:db.exec(`SELECT model,sum(attempts) attempts,sum(failed) failed,sum(completed) completed,
      round(sum(elapsed)/max(1,sum(completed))) ms FROM team_metrics WHERE day>=? GROUP BY model`,new Date(since).toISOString().slice(0,10)).toArray(),
  };
}
