import { spacesEnabled } from "./deployment";
import type { Env } from "../types";
import type { Spaces } from "./spaces";
import { KNOWLEDGE_ID, KNOWLEDGE_NAME } from "./model";

export const reservedName = (name: string) =>
  ["ardelvacommunity","ardelvaknowledge"].includes(name.normalize("NFKC").replace(/[\s\p{Cf}]+/gu, "").toLowerCase());

export const communityEnabled = (env: Env) =>
  env.ORG_SINGLE !== "on" && env.DEMO_SSO !== "on" && spacesEnabled(env);

export const knowledgeAdmin = (env: Env, userId: string) =>
  !!userId && communityEnabled(env) &&
  (env.SERVER_DEFAULT_ADMINS ?? "").split(",").some(id => id.trim() === userId);

// Append published entries with permanent keys. Never overwrite local edits or
// restore a withdrawn article on restart. Run in the caller's SQLite transaction.
const collection = [
  { key: "welcome", title: "Ardelva Knowledge 使用指南",
    text: "# Ardelva Knowledge\n\n这里是组织成员共享的只读知识库。可在团队空间中搜索、打开文档，并在组织配置模型后使用知识问答。\n\n加入组织不会自动分享你的个人笔记。发起问答时，相关文档片段会发送给组织策略选定的服务。" },
];

export function seedKnowledge(db: SqlStorage, spaces: Spaces, owner: string) {
  let space = db.exec<{space:string}>("SELECT space FROM space_categories WHERE category='common'").toArray()[0]?.space;
  if (!space) {
    space = (spaces.run(owner, "POST", ["spaces"], {name: KNOWLEDGE_NAME, all: true}) as {id:string}).id;
    db.exec("UPDATE space_categories SET category='common' WHERE space=?", space);
  }
  for (const {key, title, text} of collection) {
    const marker = KNOWLEDGE_ID + "." + key;
    if (db.exec("SELECT 1 FROM kv WHERE key=?", marker).toArray().length) continue;
    const result = spaces.run(owner, "POST", ["spaces", space, "create"], {kind:"note", title, text}) as {id:string};
    db.exec("INSERT INTO kv VALUES(?,?)", marker, result.id);
  }
}
