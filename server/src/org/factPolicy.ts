import { check, type Form } from "./spaceError";
import type { Item } from "./spaceTypes";

// SQLite evaluates the same clock for every row of one statement, including
// nested views. Times are Unix milliseconds. Old certified approvals lack
// approvedRev and are verified against the activity ledger by initDiscussion.
const ms = "round(unixepoch('now','subsec') * 1000)";
export const activeFact = `(
  json_extract(i.extra,'$.approved')=1
  AND coalesce(json_extract(i.extra,'$.approvedRev'),i.rev)=i.rev
  AND coalesce(json_extract(i.extra,'$.effectiveFrom'),0)<=${ms}
  AND coalesce(json_extract(i.extra,'$.effectiveUntil'),9007199254740991)>${ms}
)`;

export function usableFact(db: SqlStorage, id: string, rev: number, space: string): boolean {
  return db.exec(`SELECT 1 FROM space_items i WHERE i.id=? AND i.rev=? AND i.space=?
    AND i.deleted=0 AND i.kind='memory' AND ${activeFact}`,id,rev,space).toArray().length===1;
}

// Only a whitelist of proposal metadata can be written by the client. An
// omitted field preserves the existing value on save, a null clears it.
export function factProposal(db: SqlStorage, space: string, id: string, body: Form,
    current: Partial<Item> = {}, canReplace = false) {
  const factType = body.factType === undefined ? current.factType ?? "fact" : body.factType;
  check(factType==="fact"||factType==="decision"||factType==="rule"||factType==="experience",
    "无效的组织事实分类",400);
  const timestamp = (value:unknown) => {
    if (value == null) return undefined;
    check(typeof value==="number" && Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000,
      "请提供有效的毫秒时间戳",400);
    return value;
  };
  const effectiveFrom = timestamp(body.effectiveFrom===undefined ? current.effectiveFrom : body.effectiveFrom);
  const effectiveUntil = timestamp(body.effectiveUntil===undefined ? current.effectiveUntil : body.effectiveUntil);
  check(effectiveUntil===undefined || effectiveUntil>(effectiveFrom??0), "失效时间须晚于生效时间",400);
  const proposed = body.supersedes;
  let supersedes = current.supersedes;
  if (proposed === null) supersedes = undefined;
  else if (proposed !== undefined) {
    check(canReplace, "仅空间管理员可以提议替代组织事实",403);
    check(proposed && typeof proposed==="object" && "id" in proposed && "rev" in proposed &&
      typeof proposed.id==="string" && proposed.id.length>0 && proposed.id.length<=100 && proposed.id!==id &&
      typeof proposed.rev==="number" && Number.isSafeInteger(proposed.rev) && proposed.rev>0, "替代依据无效",400);
    // Do not let even a valid ID in a different space or visibility domain be
    // tested through this route. Only inherited, currently effective facts qualify.
    check(roomFact(db, space, proposed.id, proposed.rev), "待替代的组织事实不可用",409);
    supersedes = {id:proposed.id,rev:proposed.rev};
  }
  return {factType,effectiveFrom,effectiveUntil,supersedes};
}

function roomFact(db:SqlStorage, space:string, id:string, rev:number) {
  return db.exec("SELECT 1 FROM space_shared_sources_v2 WHERE space=? AND id=? AND rev=? AND kind='memory'",
    space,id,rev).toArray().length===1;
}

// The approval route already checks the actor is a space admin. An explicit
// confirmation prevents a legacy approval client from revoking a second item.
export function checkedPredecessor(db:SqlStorage, space:string, item: Item, body:Form, now:number) {
  const old = item.supersedes;
  check(item.effectiveUntil===undefined || item.effectiveUntil>now, "组织事实已过期，请先更新",409);
  if (!old || item.supersessionRev) return;
  const proof = body.confirmSupersedes;
  check(proof && typeof proof==="object" && "id" in proof && "rev" in proof &&
    proof.id===old.id && proof.rev===old.rev, "请确认待替代的组织事实及版本",409);
  check((item.effectiveFrom??0)<=now, "请在新事实生效后批准替代",409);
  check(roomFact(db,space,old.id,old.rev) &&
    !db.exec("SELECT 1 FROM document_access WHERE item=? AND inherit=0",item.id).toArray().length,
    "待替代的组织事实不可用",409);
  return old;
}
