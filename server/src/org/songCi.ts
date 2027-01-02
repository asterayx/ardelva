import { ciQuestion } from "./ciQuestion";
import type { Passage } from "./knowledge";
import { eligible } from "./knowledgeIndex";

// R4 reading.py generates an author concordance and numbered volumes. Use the
// installed revision of both, independent of the background search queue.
const documents = `SELECT i.space,s.name room,i.id,i.rev,i.title,0 part,v.text,a.path
  FROM knowledge_assets a JOIN knowledge_releases r ON r.source=a.source AND r.enabled=1
  JOIN space_items i ON i.id=a.item AND i.rev=a.rev
  JOIN spaces s ON s.id=i.space AND s.archived=0
  JOIN space_versions v ON v.item=i.id AND v.rev=i.rev
  WHERE a.source='P09' AND a.active=1 AND i.kind='note' AND i.space=?
  AND i.id NOT IN (SELECT value FROM json_each(?)) AND ${eligible}`;
type Page = Passage & {path:string};
const plain = (s:string) => s.slice(0, 40).replace(/[<>&*_~\x60\[\]\\]/g, "");

export function songCiCatalog(db:SqlStorage, space:string|null, rooms:string[], denied:string[], text:string) {
  if (!space || !rooms.includes(space)) return;
  const request = ciQuestion(text);
  if (!request) return;
  const {author, countOnly} = request;
  const needle = "- " + author + "　";
  const hidden = JSON.stringify(denied);
  const indexes = db.exec<Page>(documents + ` AND a.path GLOB '诗词曲赋/全宋詞/索引-*.md'
    AND instr(v.text,?)>0 LIMIT 2`, space, hidden, needle).toArray();
  if (indexes.length !== 1) return;
  const {path: indexPath, ...index} = indexes[0];
  const line = index.text.split("\n").find(s => s.startsWith(needle));
  if (!line) return;
  const paths = line.slice(needle.length).split("、").map(link =>
    /^\[\[09\. Chinese Literature\/P09\/(诗词曲赋\/全宋詞\/\d{4}\.md)\|\d+\]\]$/.exec(link)?.[1]);
  if (paths.length > 12 || paths.some(p => !p) || new Set(paths).size !== paths.length) return;
  const volumes = db.exec<Page>(documents + " AND a.path IN (SELECT value FROM json_each(?)) ORDER BY a.path",
    space, hidden, JSON.stringify(paths)).toArray();
  let partial = volumes.length !== paths.length, total = 0;
  const sources: Passage[] = [index];
  const groups: string[] = [];
  for (const {path, ...volume} of volumes) {
    const works: string[] = [];
    for (const entry of volume.text.split(/^## /m).slice(1)) {
      const item = /^([^\n]+)\n\n全宋詞 · 宋 · ([^\n]+?) · 原序 \d+ · ci\.song\.\d+\.json\n\n([^\n]+)/.exec(entry);
      if (!item) { partial = true; continue; }
      if (item[2] !== author) continue;
      const opening = item[3].split(/[，。、？！；]/, 1)[0].trim();
      works.push(++total + ". 《" + plain(item[1]) + "》 · " + plain(opening));
    }
    if (!works.length) { partial = true; continue; }
    const heading = "第 " + Number(path.slice(-7,-3)) + " 册";
    volume.text = countOnly ? heading + " · " + works.length + " 条" : heading + "\n\n" + works.join("\n");
    groups.push(volume.text);
    sources.push(volume);
  }
  index.text = "《全宋詞》" + (partial ? "目前可核对到" : "收录") + "署名“" + author + "”的词作 **" + total
    + " 条**。" + (partial ? "部分分册未能核对，不能据此确定总数。" : "按本版署名逐条统计，可能含异署或重出。");
  const answer = countOnly ? index.text : [index.text, ...groups].join("\n\n");
  return {answer, sources, methods:["作者索引"], partial};
}
