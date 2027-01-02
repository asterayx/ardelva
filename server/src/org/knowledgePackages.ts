import { FileUpload, type ObjectFile, type SpaceFiles } from "./spaceFiles";
import { base64ToBytes } from "../secure";
import { materialize } from "./knowledgeIndex";
import catalog from "./knowledgeCatalog.json";
import { check, short, SpaceError, type Form } from "./spaceError";
import type { Spaces } from "./spaces";
import type { describe } from "./analytics";

type Snapshot = Awaited<ReturnType<typeof describe>>;
type Asset = { path: string; text?: string; revision?: string; hash: string };
type Staged = Asset & { object?: { id: string; size: number } | null };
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
  ensureCatalog(db, spaces, actor, space);
  return space;
}

// Keep stable paths and existing edits when upgrading a seven-pack organization.
function ensureCatalog(db: SqlStorage, spaces: Spaces, actor: string, space: string) {
  const create = (title: string, text: string) => {
    if (
      !db.exec("SELECT 1 FROM space_items WHERE space=? AND title=? COLLATE NOCASE", space, title).toArray()
        .length
    )
      spaces.run(actor, "POST", ["spaces", space, "create"], { kind: "note", title, text });
  };
  const lines = ["# Ardelva Knowledge"];
  for (const c of catalog.categories) {
    if (c.id === "01") lines.push("## Professional Intelligence · 专业工作智能");
    if (c.id === "08") lines.push("## Personal Intelligence · 个人生活智能");
    lines.push("- [[" + directory(c.id) + "/README.md|" + c.id + " " + c.zh + " · " + c.name + "]]");
    const sources = catalog.sources.filter((s) => s.category === c.id);
    const text = [
      "# " + c.name + " · " + c.zh,
      "## Sources / 来源",
      ...sources.map(
        (s) =>
          `- [[${directory(c.id)}/${s.id}/README.md|${s.id} · ${s.name}]] · [来源](${s.source_url}) — ${s.license}`,
      ),
      "各来源安装后请查看对应目录中的 SOURCES、LICENSE 和数据字典。未安装的来源不可用于回答。",
      "## Prompts / 示例任务",
      ...c.prompts.map((p) => "- " + p),
      "请注明原始出处、版本、统计口径和缺失项，将结果保存到个人库。",
    ].join("\n\n");
    create(directory(c.id) + "/README.md", text);
  }
  create(
    "Ardelva Knowledge.md",
    [
      ...lines,
      "## Skills · Templates",
      "共享技能与模板由管理员安装维护。个人问题、记录和生成成果请保存至个人库。",
    ].join("\n\n"),
  );
}

async function sha256(input: string | Uint8Array) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    typeof input === "string" ? new TextEncoder().encode(input) : input,
  );
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
}

async function validate(asset: Asset) {
  check(asset && typeof asset === "object" && typeof asset.hash === "string", "无效文件", 400);
  const path = short(asset.path, 180);
  check(
    !("object" in asset) &&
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
      : (path.endsWith(".md") || /^Skills\/p\d{2}-[a-z0-9-]+\/scripts\/run\.py$/.test(path)) &&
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
  files: SpaceFiles,
  space: string,
  actor: string,
  method: string,
  segments: string[],
  data: Form,
  verify: () => void,
  canManageCredentials: boolean,
  describeSnapshot: (revision: string) => Promise<Snapshot>,
  audit: (action: string, id: string, version: string) => void,
) {
  verify();
  const db = storage.sql;
  // The self-host launcher also preflights writes here, including the gateway's
  // cookie CSRF, origin, session and organization permission checks.
  if ((method === "GET" && !segments.length) ||
      (method === "POST" && segments.length === 1 && segments[0] === "authorize")) {
    const sources = catalog.sources.map(({ id, category, install_mode, terms, notice, source_url }) => ({
      id,
      category,
      mode: install_mode ?? "bundled",
      terms,
      notice,
      source_url,
      ...db.exec("SELECT version,enabled,updated FROM knowledge_releases WHERE source=?", id).toArray()[0],
      assets: db.exec("SELECT count(*) n FROM knowledge_assets WHERE source=? AND active=1", id).one().n,
      parts: db
        .exec("SELECT part,hash FROM knowledge_parts WHERE source=? AND actor=? ORDER BY part", id, actor)
        .toArray(),
    }));
    return { space, sources, canManageCredentials };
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
  const external = source.install_mode === "external_install";
  if (op !== "disable" && !external)
    check(source.redistribution_status !== "quarantined", "来源尚未通过授权审核", 403);
  // This confirmation records the customer's decision for this source and edition.
  // It never grants redistribution rights or modifies the offline approval list.
  let scope = "";
  if (op !== "disable" && external) {
    const c = data.confirmation as Form | undefined;
    check(
      c?.source === id &&
        c.use === "internal" &&
        typeof c.version === "string" &&
        digest.test(c.version) &&
        typeof c.basis === "string" &&
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,95}$/.test(c.basis) &&
        (op !== "publish" || data.version === c.version),
      "请确认该版本的组织内部使用依据",
      403,
    );
    scope = JSON.stringify([id, c.version, c.basis, source.terms]);
  }
  if (op === "part" || op === "file") {
    const { part, payload } = data;
    check(typeof part === "number" && Number.isInteger(part) && part >= 0 && part < 4096, "无效请求", 400);
    const stage = (hash: string, content: string) => {
      verify();
      db.exec("INSERT OR REPLACE INTO knowledge_parts VALUES(?,?,?,?,?)", id, actor, part, hash, content);
      return { hash };
    };
    if (op === "file") {
      check(external, "仅限外部来源", 403);
      const path = short(data.path, 180);
      check(
        /^Assets\/[A-Za-z0-9_.-]+\.(jpg|jpeg|png|svg|pdf|json)$/i.test(path) &&
          typeof payload === "string" &&
          payload.length > 0 &&
          payload.length <= 8 * 1024 * 1024 &&
          payload.length % 4 === 0 &&
          /^[A-Za-z0-9+/]+={0,2}$/.test(payload),
        "附件无效",
        400,
      );
      const hash = await sha256(base64ToBytes(payload));
      check(hash === data.hash, "附件摘要不匹配", 400);
      const partHash = await sha256(scope + "\n" + path + "\n" + hash);
      verify();
      const prior = db
        .exec("SELECT hash FROM knowledge_assets WHERE source=? AND path=?", id, path)
        .toArray()[0];
      // File paths include their content hash. An existing immutable object can be restored.
      if (prior) {
        check(prior.hash === hash, "附件路径冲突", 409);
        return stage(partHash, JSON.stringify({ scope, assets: [{ path, hash, object: null }] }));
      }
      return files.upload(new FileUpload(payload), (object) =>
        stage(partHash, JSON.stringify({ scope, assets: [{ path, hash, object }] })),
      );
    }
    check(typeof payload === "string" && payload.length <= 480000, "无效请求", 400);
    let assets: Asset[];
    try {
      assets = JSON.parse(payload);
    } catch {
      throw new SpaceError("分块格式无效");
    }
    check(Array.isArray(assets) && assets.length > 0 && assets.length <= 100, "无效请求", 400);
    await Promise.all(assets.map(validate));
    if (external)
      check(
        assets.every((a) => a.revision === undefined),
        "外部来源仅支持图文",
        400,
      );
    const hash = await sha256(external ? scope + "\n" + payload : payload);
    return stage(hash, external ? JSON.stringify({ scope, assets }) : payload);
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
      const stored = JSON.parse(row.payload);
      if (external) check(stored.scope === scope, "授权或版本已更改", 409);
      yield* (external ? stored.assets : stored) as Staged[];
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
    if (!disable) ensureCatalog(db, spaces, actor, space);
    const prefix = directory(source.category) + "/" + id + "/";
    const titleFor = (path: string) => {
      if (id.startsWith("P") && /^(Skills|Templates)\//.test(path)) {
        check(
          path.startsWith("Skills/p" + source.category + "-") || path.startsWith("Templates/" + id + "/"),
          "共享路径与来源不符",
          400,
        );
        return path;
      }
      return prefix + path;
    };
    const seen = new Set<string>();
    const write = (action: string, target: string, body: Form, snapshot?: Snapshot, file?: ObjectFile) =>
      spaces.run(
        actor,
        "POST",
        ["spaces", space, action, target],
        body,
        false,
        false,
        true,
        file,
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
        row && row.rev === a.rev && !row.deleted === !!a.active && row.title === titleFor(a.path),
        "管理员已修改资料，请先核对版本",
        409,
      );
      return row.rev;
    }
    let changed = 0;
    for (const a of entries()) {
      const title = titleFor(a.path);
      check(!seen.has(title.toLowerCase()), "重复文件", 409);
      seen.add(title.toLowerCase());
      const prior = db
        .exec<Installed>("SELECT * FROM knowledge_assets WHERE source=? AND path=?", id, a.path)
        .toArray()[0];
      const snapshot = a.revision ? snapshots.get(a.revision) : undefined;
      const body = snapshot ? { kind: "table", revision: a.revision } : { kind: "note", text: a.text };
      let item = prior?.item;
      if (prior) {
        if (a.object !== undefined) check(prior.hash === a.hash, "附件路径冲突", 409);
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
            .exec(
              "SELECT 1 FROM space_items WHERE space=? AND title=? COLLATE NOCASE AND deleted=0",
              space,
              title,
            )
            .toArray().length,
          "同名文件已存在",
          409,
        );
        if (a.object !== undefined) {
          check(external && a.object, "附件状态已变化，请重新上传", 409);
          const file = files.pending(a.object.id, a.object.size);
          item = write("create", "", { kind: "file", title }, undefined, file).id;
        } else item = write("create", "", { ...body, title }, snapshot).id;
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
      if (seen.has(titleFor(prior.path).toLowerCase())) continue;
      write("delete", prior.item, { rev: current(prior) });
      db.exec("UPDATE knowledge_assets SET active=0,rev=rev+1 WHERE item=?", prior.item);
      changed++;
    }
    db.exec("DELETE FROM knowledge_parts WHERE source=? AND actor=?", id, actor);
    db.exec("INSERT OR REPLACE INTO knowledge_releases VALUES(?,?,?,?)", id, version, +!disable, Date.now());
    if (scope) audit("knowledge.external.confirm", id, scope);
    audit(disable ? "knowledge.disable" : "knowledge.publish", id, version);
    return { id, version, changed, assets: seen.size };
  });
}
