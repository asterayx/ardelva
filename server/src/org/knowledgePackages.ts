import { materialize } from "./knowledgeIndex";
import catalog from "./knowledgeCatalog.json";
import { check, short, SpaceError, type Form } from "./spaceError";
import type { Spaces } from "./spaces";
import type { describe } from "./analytics";

type Snapshot = Awaited<ReturnType<typeof describe>>;
type Asset = { path: string; text?: string; revision?: string; hash: string };
type Installed = { path: string; item: string; rev: number; hash: string; active: number };
const directory = (id: string) => id + ". " + catalog.categories.find((c) => c.id === id)!.name;
const digest = /^[0-9a-f]{64}$/;

export function initializeKnowledge(db: SqlStorage, spaces: Spaces, actor: string) {
  const space = spaces.ensureCommon(actor, true)!;
  db.exec(`
    CREATE TABLE knowledge_releases(source TEXT PRIMARY KEY, version TEXT, enabled INTEGER, updated INTEGER);
    CREATE TABLE knowledge_assets(source TEXT, path TEXT, item TEXT UNIQUE, rev INTEGER, hash TEXT, active INTEGER,
      PRIMARY KEY(source,path));
    CREATE TABLE knowledge_parts(source TEXT, actor TEXT, part INTEGER, hash TEXT, payload TEXT,
      PRIMARY KEY(source,actor,part));
  `);
  for (const c of catalog.categories) {
    const sources = catalog.sources.filter((s) => s.category === c.id);
    const text = [
      "# " + c.name + " · " + c.zh,
      "## Sources / 来源",
      ...sources.map((s) => `- [${s.id} · ${s.name}](${s.source_url}) — ${s.license}`),
      "各来源安装后请查看对应目录中的 SOURCES、LICENSE 和数据字典。未安装的来源不可用于回答。",
      "## Prompts / 示例任务",
      ...c.prompts.map((p) => "- " + p),
      "请注明原始出处、版本、统计口径和缺失项，将结果保存到个人库。",
    ].join("\n\n");
    spaces.run(actor, "POST", ["spaces", space, "create"], {
      kind: "note",
      title: directory(c.id) + "/README.md",
      text,
    });
  }
  return space;
}

async function sha256(input: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
}

async function validate(asset: Asset) {
  check(asset && typeof asset === "object" && typeof asset.hash === "string", "无效文件", 400);
  const path = short(asset.path, 180);
  check(
    path === asset.path &&
      path.split("/").every((p) => p.trim() === p && p && p !== "." && p !== "..") &&
      !/[\\\x00-\x1f]/.test(path) &&
      digest.test(asset.hash),
    "无效文件",
    400,
  );
  check(
    asset.revision !== undefined
      ? asset.revision === asset.hash && asset.text === undefined
      : path.endsWith(".md") &&
          typeof asset.text === "string" &&
          asset.text.length <= 250000 &&
          asset.hash === (await sha256(asset.text)),
    "无效知识资料",
    400,
  );
}

// Uploads are private to the administrator. Only a complete, ordered set of
// parts is made visible, through the normal Spaces writer in one transaction.
export async function knowledgeRequest(
  storage: DurableObjectStorage,
  spaces: Spaces,
  space: string,
  actor: string,
  method: string,
  segments: string[],
  data: Form,
  verify: () => void,
  describeSnapshot: (revision: string) => Promise<Snapshot>,
  audit: (action: string, id: string, version: string) => void,
) {
  verify();
  const db = storage.sql;
  if (method === "GET" && !segments.length) {
    const sources = catalog.sources.map(({ id }) => ({
      id,
      ...db.exec("SELECT version,enabled,updated FROM knowledge_releases WHERE source=?", id).toArray()[0],
      assets: db.exec("SELECT count(*) n FROM knowledge_assets WHERE source=? AND active=1", id).one().n,
      parts: db
        .exec("SELECT part,hash FROM knowledge_parts WHERE source=? AND actor=? ORDER BY part", id, actor)
        .toArray(),
    }));
    return { space, sources };
  }
  if (method === "POST" && segments.length === 1 && segments[0] === "index") {
    // With no embedding provider the normal query path lazily covers only 25
    // missing documents. Prime lexical passages in bounded, restartable steps.
    return storage.transactionSync(() => {
      const missing = db
        .exec<{ id: string; rev: number }>(
          `SELECT i.id,i.rev FROM team_text_missing m
        JOIN space_items i ON i.id=m.id WHERE i.space=? AND i.deleted=0 AND i.kind='note'
        AND (i.rev>1 OR coalesce(json_extract(i.extra,'$.home'),0)=0) LIMIT 32`,
          space,
        )
        .toArray();
      let bytes = 0,
        processed = 0;
      for (const { id, rev } of missing) {
        const { text } = db
          .exec<{ text: string }>("SELECT text FROM space_versions WHERE item=? AND rev=?", id, rev)
          .one();
        materialize(db, id, rev, text);
        processed++;
        bytes += text.length;
        if (bytes >= 256000) break;
      }
      return { processed };
    });
  }
  const [id, op] = segments,
    source = catalog.sources.find((s) => s.id === id);
  check(method === "POST" && source && segments.length === 2, "无效请求", 400);
  check(op === "disable" || (id !== "M05" && id !== "M11"), "来源尚未通过授权审核", 403);
  if (op === "part") {
    const { part, payload } = data;
    check(
      typeof part === "number" &&
        Number.isInteger(part) &&
        part >= 0 &&
        part < 4096 &&
        typeof payload === "string" &&
        payload.length <= 480000,
      "无效请求",
      400,
    );
    let assets: Asset[];
    try {
      assets = JSON.parse(payload);
    } catch {
      throw new SpaceError("分块格式无效");
    }
    check(Array.isArray(assets) && assets.length > 0 && assets.length <= 100, "无效请求", 400);
    await Promise.all(assets.map(validate));
    const hash = await sha256(payload);
    verify();
    db.exec("INSERT OR REPLACE INTO knowledge_parts VALUES(?,?,?,?,?)", id, actor, part, hash, payload);
    return { hash };
  }
  const disable = op === "disable";
  check(disable || op === "publish", "无效请求", 400);
  const version = short(data.version, 64);
  check(digest.test(version), "版本无效", 400);
  const hashes = disable ? [] : data.parts;
  check(Array.isArray(hashes) && (disable || hashes.length > 0) && hashes.length <= 4096, "无效请求", 400);
  function* entries() {
    for (const [part, hash] of (hashes as string[]).entries()) {
      const row = db
        .exec<{ payload: string; hash: string }>(
          "SELECT payload,hash FROM knowledge_parts WHERE source=? AND actor=? AND part=?",
          id,
          actor,
          part,
        )
        .toArray()[0];
      check(row && row.hash === hash, "分块已更改，请重试", 409);
      yield* JSON.parse(row.payload) as Asset[];
    }
  }
  const snapshots = new Map<string, Snapshot>();
  for (const asset of entries())
    if (asset.revision) {
      check(snapshots.size < 64, "表格过多", 400);
      snapshots.set(asset.revision, await describeSnapshot(asset.revision));
    }
  return storage.transactionSync(() => {
    verify();
    const old = db
      .exec<{ version: string; enabled: number }>(
        "SELECT version,enabled FROM knowledge_releases WHERE source=?",
        id,
      )
      .toArray()[0];
    check(
      (old?.version ?? null) === data.previous &&
        (old?.enabled ?? 0) === data.enabled &&
        (!disable || old?.version === version),
      "版本已变化",
      409,
    );
    const prefix = directory(source.category) + "/" + id + "/";
    const seen = new Set<string>();
    const write = (action: string, target: string, body: Form, snapshot?: Snapshot) =>
      spaces.run(
        actor,
        "POST",
        ["spaces", space, action, target],
        body,
        false,
        false,
        true,
        undefined,
        false,
        snapshot,
      ) as { id: string };
    function current(a: Installed) {
      const row = db
        .exec<{ rev: number; deleted: number; title: string }>(
          "SELECT rev,deleted,title FROM space_items WHERE id=? AND space=?",
          a.item,
          space,
        )
        .toArray()[0];
      check(
        row && row.rev === a.rev && !row.deleted === !!a.active && row.title === prefix + a.path,
        "管理员已修改资料，请先核对版本",
        409,
      );
      return row.rev;
    }
    let changed = 0;
    for (const a of entries()) {
      const title = prefix + a.path;
      check(!seen.has(title.toLowerCase()), "重复文件", 409);
      seen.add(title.toLowerCase());
      const prior = db
        .exec<Installed>("SELECT * FROM knowledge_assets WHERE source=? AND path=?", id, a.path)
        .toArray()[0];
      const snapshot = a.revision ? snapshots.get(a.revision) : undefined;
      const body = snapshot ? { kind: "table", revision: a.revision } : { kind: "note", text: a.text };
      let item = prior?.item;
      if (prior) {
        let rev = current(prior);
        if (prior.active && prior.hash === a.hash) continue;
        if (!prior.active) write("restore", item, { rev: rev++ });
        if (prior.hash !== a.hash) {
          if (snapshot) {
            const previous = db
              .exec("SELECT json_extract(extra,'$.analyticalRevision') r FROM space_items WHERE id=?", item)
              .one().r;
            write("publishSnapshot", item, { previous, revision: a.revision }, snapshot);
          } else write("save", item, { rev, text: a.text });
        }
      } else {
        check(
          !db
            .exec("SELECT 1 FROM space_items WHERE space=? AND title=? COLLATE NOCASE AND deleted=0", space, title)
            .toArray().length,
          "同名文件已存在",
          409,
        );
        item = write("create", "", { ...body, title }, snapshot).id;
      }
      db.exec(
        "INSERT OR REPLACE INTO knowledge_assets SELECT ?,?,id,rev,?,1 FROM space_items WHERE id=?",
        id,
        a.path,
        a.hash,
        item,
      );
      changed++;
    }
    for (const prior of db
      .exec<Installed>("SELECT * FROM knowledge_assets WHERE source=? AND active=1", id)
      .toArray()) {
      if (seen.has((prefix + prior.path).toLowerCase())) continue;
      write("delete", prior.item, { rev: current(prior) });
      db.exec("UPDATE knowledge_assets SET active=0,rev=rev+1 WHERE item=?", prior.item);
      changed++;
    }
    db.exec("DELETE FROM knowledge_parts WHERE source=? AND actor=?", id, actor);
    db.exec("INSERT OR REPLACE INTO knowledge_releases VALUES(?,?,?,?)", id, version, +!disable, Date.now());
    audit(disable ? "knowledge.disable" : "knowledge.publish", id, version);
    return { id, version, changed, assets: seen.size };
  });
}
