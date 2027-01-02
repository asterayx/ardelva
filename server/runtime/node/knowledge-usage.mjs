// Read a single committed snapshot. Only aggregate counts and sizes leave this worker.
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

const {data,org,space,shared}=workerData;
if (![org,space].every(s=>/^[a-zA-Z0-9_-]{1,128}$/.test(s))) throw Error("Invalid scope");
const root=join(data,"node-v1");
const catalog=new DatabaseSync(join(root,"catalog.db"),{readOnly:true});
catalog.exec("PRAGMA busy_timeout=3000");
const row=catalog.prepare("SELECT id FROM objects WHERE kind='ORG' AND name=?").get(org);
catalog.close();
if (!/^[a-f0-9]{64}$/.test(row?.id)) throw Error("Unknown organization");

const db=new DatabaseSync(join(root,row.id+".db"),{readOnly:true});
db.exec("PRAGMA busy_timeout=3000; BEGIN");
const sources=db.prepare(`
  SELECT a.source, count(*) AS assets, sum(coalesce(octet_length(v.text),0)) AS documents,
    sum(coalesce((SELECT sum(length(p.vector)) FROM team_passages p
      WHERE p.id=a.item AND p.rev=a.rev AND p.dense=1),0)) AS vectors, 0 AS tables
  FROM knowledge_assets a JOIN space_items i ON i.id=a.item
  LEFT JOIN space_versions v ON v.item=a.item AND v.rev=a.rev
  WHERE i.space=? AND a.active=1 GROUP BY a.source ORDER BY a.source`).all(space);
const snapshots=db.prepare(`
  SELECT a.hash,min(a.source) AS source FROM knowledge_assets a JOIN space_items i ON i.id=a.item
  WHERE a.active=1 AND i.space=? AND i.kind='table' GROUP BY a.hash`).all(space);
db.close();
for (const {hash,source} of snapshots) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid snapshot");
  const file=lstatSync(join(root,"analytics",org,space,hash+".sqlite"));
  if (!file.isFile()) throw Error("Missing snapshot");
  sources.find(s=>s.source===source).tables+=file.size;
}
const result={sources,at:Date.now()};
// The archive and unpacked sources may serve more than one organization.
// Never attribute these files to a package or expose them to tenant admins.
if (shared) {
  function size(path) {
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if (!stat) return 0;
    if (stat.isFile()) return stat.size;
    if (!stat.isDirectory()) return 0;
    let names;
    try { names=readdirSync(path); }
    catch (error) {
      // A concurrent installer can remove its staging directory after lstat.
      if (error.code==="ENOENT") return 0;
      throw error;
    }
    return names.reduce((sum,name)=>sum+size(join(path,name)),0);
  }
  result.cache=size(join(data,"knowledge"));
}
parentPort.postMessage(result);
