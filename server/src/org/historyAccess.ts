import type { KnowledgeTurn } from "./knowledgeHistoryTypes";
import { eligible } from "./knowledgeIndex";

type Ref = [id: string, space: string, rev: number];

// Send only the dependencies. Neither the archived question nor the generated answer
// should be sent back to the organization (or any model) to approve a page.
export function historyDependencies(turns: KnowledgeTurn[]): (Ref[] | null)[] {
  return turns.map(t => {
    if (!t.result) return t.state === "complete" ? null : [];
    if (t.state !== "complete" || !Array.isArray(t.result.sources)) return null;
    return t.result.sources.map(s => [s.id,s.space,s.rev]);
  });
}

// Called synchronously in Org with the current member's authorized room set. A
// single stale reference invalidates its entire turn, including the title.
export function visibleTurns(db: SqlStorage, dependencies: (Ref[] | null)[], rooms: string[], denied: string[]) {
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
  return dependencies.map(group => !!group && group.every(([id,space,rev]) =>
    Number.isSafeInteger(rev) && versions.get(JSON.stringify([id,space])) === rev));
}
