// Shared by the standalone Node process and the temporary local workerd.
// Synthetic one-hot vectors create lexical ties. They do not measure model quality.
import { MemoryDB } from "../../src/memory/db.ts";
import { MemoryService } from "../../src/memory/service.ts";
import { EmbeddingClient, embeddingSignature } from "../../src/memory/retrieval.ts";
import { candidates, rankPassages } from "../../src/org/knowledge.ts";
import { initKnowledge, materialize, signatureFor } from "../../src/org/knowledgeIndex.ts";
import { emptyConfig } from "../../src/types.ts";

const config = emptyConfig();
const model = { id: "fixture", model: "Qwen3-Embedding-8B", kind: "openaiEmbedding", name: "local",
  extraHeaders: "", baseURL: "https://example.invalid", dimensions: 1024 };
config.services = [model];
export const fixtureSignature = domain => domain === "personal" ? embeddingSignature(model) : signatureFor(model);
const rooms = Array.from({ length: 10 }, (_, i) => "r" + i);
const code = i => "MRC" + String(i).padStart(7, "0");
const vector = i => {
  const v = new Float32Array(1024);
  v[i % 1024] = 1;
  return v;
};
EmbeddingClient.prototype.embed = async texts => texts.map(s => {
  const hit = s.match(/MRC(\d+)/);
  if (!hit) throw Error("missing synthetic key");
  return vector(Number(hit[1]));
});
const template = "蓝杉验收交付回款节点待核对。".repeat(100);
export {config,model,rooms,code,vector};
const passage = (i, len) => (code(i) + " " + template).slice(0, len);

export function seed(sql, domain, start, count, benchUser = undefined) {
  if (domain === "personal") {
    const db = new MemoryDB(sql);
    const prefix=benchUser===undefined ? "" : "u"+benchUser+"-";
    const base=benchUser===undefined ? 0 : 1000000+benchUser*100000;
    if (!start) db.init();
    for (let i = start; i < start + count; i++) {
      const source = ["note", "note", "note", "document", "conversation"][i % 5];
      db.insertChunks([{ id: prefix+"c" + i, source, sourceID: prefix+"s" + i, title: "合成资料",
        content: passage(base+i, 1000), context: "", ord: 0, created: 1,
        convID: source === "conversation" ? prefix+"s" + i : null }], [vector(base+i)], embeddingSignature(model));
    }
    return;
  }

  if (!start) {
    sql.exec(`CREATE TABLE spaces(id TEXT PRIMARY KEY,name TEXT,archived INTEGER);
      CREATE TABLE space_items(space TEXT,id TEXT PRIMARY KEY,title TEXT,kind TEXT,rev INTEGER,author TEXT,modified INTEGER,deleted INTEGER,extra TEXT);
      CREATE INDEX space_items_list ON space_items(space,modified);
      CREATE TABLE space_versions(item TEXT,rev INTEGER,text TEXT,PRIMARY KEY(item,rev));
      CREATE TABLE document_access(item TEXT PRIMARY KEY,inherit INTEGER);
      CREATE TABLE document_grants(item TEXT PRIMARY KEY);`);
    if(benchUser!==undefined) sql.exec(`ALTER TABLE spaces ADD COLUMN owner TEXT DEFAULT 'owner';
      ALTER TABLE document_grants ADD COLUMN subject TEXT;
      ALTER TABLE document_grants ADD COLUMN role TEXT;
      CREATE TABLE space_grants(space TEXT,subject TEXT,role TEXT,PRIMARY KEY(space,subject));
      CREATE TABLE team_tree(child TEXT,parent TEXT,inherit INTEGER);
      CREATE TABLE group_members(user_id TEXT,group_id TEXT);
      CREATE VIEW team_groups AS SELECT * FROM group_members;`);
    initKnowledge(sql);
    for (const room of rooms) sql.exec("INSERT INTO spaces(id,name,archived) VALUES(?,?,0)", room, room);
  }
  if(!start && benchUser!==undefined) {
    sql.exec("UPDATE team_index_state SET signature=?",signatureFor(model));
    sql.exec("INSERT INTO space_grants SELECT id,'*','reader' FROM spaces");
    sql.exec("INSERT INTO document_access VALUES('d0',0)");
    sql.exec("INSERT INTO document_grants VALUES('d0','u:owner','reader')");
  }
  for (let first = start; first < start + count; first += 10) {
    const d = first / 10;
    const id = "d" + d;
    const body = Array.from({ length: 10 }, (_, i) => passage(first + i, 1100)).join("");
    sql.exec("INSERT INTO space_items VALUES(?,?,?,'note',2,'a',?,0,'{}')",
      rooms[d % 10], id, "合成审批", d);
    sql.exec("INSERT INTO space_versions VALUES(?,2,?)", id, body);
    materialize(sql, id, 2, body);
    for (let i = 0; i < 10; i++) {
      sql.exec("UPDATE team_passages SET signature=?,vector=? WHERE id=? AND part=?",
        signatureFor(model), vector(first+i).buffer, id, i);
    }
    sql.exec("DELETE FROM team_index_jobs WHERE id=?",id);
  }
}

export function createQuery(sql, domain, size, lexicalOnly = false, experimentalQwenIndex = false, question = false) {
  const questionFor = i => code(i) + (question ? " 对应的验收回款节点是什么？" : "");
  if (domain === "personal") {
    const service = new MemoryService({ sql, experimentalQwenIndex, config: () => config, secret: async () => "",
      timeZone: () => "UTC", changed() {}, note() {} });
    service.init();
    return async index => {
      const target = (index * 7919 + 17) % size;
      const result = await service.search(questionFor(target), { useRerank: false, limit: 6 });
      return { found: result.hits.some(h => h.chunk?.id === "c" + target),
        partial: !!result.degraded };
    };
  }

  const denied = ["d0"];
  return async index => {
    // Each question has an authorized target. The first document is always blocked.
    const target = 10 + ((index * 7919 + 17) % (size - 10));
    const scope = domain === "sparse" ? [rooms[Math.floor(target/10) % 10]] : rooms;
    const query = questionFor(target);
    const { docs, complete, partial } = candidates(sql, scope, query, denied);
    const valid = rows => {
      if (rows.some(d => denied.includes(d.id) || !scope.includes(d.space) || d.rev !== 2)) {
        throw Error("unexpected evidence");
      }
    };
    valid(docs);
    const result = await rankPassages(sql, docs, query, lexicalOnly ? emptyConfig() : config, async () => "", valid,
      scope, denied, complete, new AbortController().signal);
    valid(result.sources);
    if (!lexicalOnly && !result.methods.includes("向量")) throw Error("missing vector path");
    return { found: result.sources.some(d => d.id === "d" + Math.floor(target/10) && d.part === target % 10),
      partial: !!(partial || result.partial) };
  };
}
