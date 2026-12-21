import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {digest,fixture} from "./corpus.mjs";

assert.equal(digest,"f3f9d7582d930751852e4fec636c627f2cc4cc99c6c5ee6db9dd33ce3b8e2f39");
assert.equal(readFileSync(new URL("./frozen.json",import.meta.url),"utf8"),fixture);
export {digest};
export const {documents,questions}=JSON.parse(fixture);
export function ann() {
  const notes=documents.filter(d=>d.kind==="note").map(({id,title,content})=>({id,text:title+"\n笔记："+title+"\n"+content}));
  const queries=questions.filter(q=>q.scope==="documents").map(({id,question,gold,category})=>({id,text:question,gold,category}));
  assert.equal(notes.length,1600);
  assert.equal(queries.length,800);
  return {notes,queries};
}
