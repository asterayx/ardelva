import type { KnowledgeTurn, SnapshotProof } from "./knowledgeHistoryTypes";
import { eligible } from "./knowledgeIndex";

type Ref = [id: string, space: string, rev: number, snapshot?:SnapshotProof];

// Send only the dependencies. Neither the archived question nor the generated answer
// should be sent back to the organization (or any model) to approve a page.
export function historyDependencies(turns: KnowledgeTurn[]): (Ref[] | null)[] {
  return turns.map(t => {
    if (!t.result) return t.state === "complete" ? null : [];
    if (t.state !== "complete" || !Array.isArray(t.result.sources)) return null;
    return (t.dependencies??t.result.sources).map(s => s.snapshot ? [s.id,s.space,s.rev,s.snapshot] : [s.id,s.space,s.rev]);
  });
}

// Called synchronously in Org with the current member's authorized room set. A
// single stale reference invalidates its entire turn, including the title.
export function visibleTurns(db: SqlStorage, dependencies: (Ref[] | null)[], rooms: string[], denied: string[],
    verifyTable?: (id:string,space:string,rev:number,snapshot:SnapshotProof)=>boolean) {
  const allowed = new Set(rooms);
  const blocked = new Set(denied);
  const versions = new Map<string, number>();
  const refs = new Set<string>();
  for (const group of dependencies) {
    for (const [id,space] of group ?? []) {
      if (allowed.has(space) && !blocked.has(id)) refs.add(id);
    }
  }
  if (refs.size) {
    for (const row of db.exec<{id:string;space:string;rev:number}>(
      `SELECT i.id,i.space,i.rev FROM space_items i WHERE i.id IN (SELECT value FROM json_each(?)) AND ${eligible}`,
      JSON.stringify([...refs]))) {
      versions.set(JSON.stringify([row.id,row.space]),row.rev);
    }
  }
  // Memoize within this synchronous permission check only. Many turns can
  // depend on the same analysis table or table directory.
  const checked = new Map<string,boolean>();
  function visibleTable(id:string,space:string,rev:number,snapshot:SnapshotProof) {
    if (!allowed.has(space) || blocked.has(id) || !verifyTable) return false;
    const key = JSON.stringify([id,space,rev,snapshot.revision,snapshot.admin]);
    if (!checked.has(key)) checked.set(key,verifyTable(id,space,rev,snapshot));
    return checked.get(key)!;
  }
  return dependencies.map(group => !!group && group.every(([id,space,rev,snapshot]) =>
    Number.isSafeInteger(rev) && (snapshot
      ? visibleTable(id,space,rev,snapshot)
      : versions.get(JSON.stringify([id,space])) === rev)));
}
