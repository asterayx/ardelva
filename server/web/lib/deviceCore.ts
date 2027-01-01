import { tableDocument } from "../../src/library";
import type { TableMeta } from "../../src/tables/types";
import { changedPages, joinPages, pageSize } from "./sqlitePages";
import type { Database, SqlJsStatic, SqlValue } from "sql.js";
import { deviceRequest, syncTables } from "./deviceServiceCore";
import { reportRemoteProgress } from "./remoteProgress";

let configuredEngine: Promise<SqlJsStatic> | null = null;

export function configureSqlEngine(promise: Promise<SqlJsStatic>): Promise<SqlJsStatic> {
  configuredEngine = promise;
  return promise;
}

export function getSqlEngine(): Promise<SqlJsStatic> {
  if (!configuredEngine) throw Error("SQLite 引擎尚未初始化");
  return configuredEngine;
}

export type Store = {
  nativePages?: Parameters<typeof deviceRequest>[5];
  vaultName?: string;
  read: (key: string) => Promise<unknown>;
  readMany?: (keys: string[]) => Promise<Map<string, unknown>>;
  seedSqlite?: (bytes: Uint8Array | undefined) => void;
  lastCommit?: () => { generation: unknown; pages: Uint8Array } | undefined;
  write: (changes: Map<string, unknown>, catalog?: string, definitions?: Record<string, string>) => Promise<void>;
};

export function sqlAdapter(db: Database) {
  return {
    exec(query: string, ...values: SqlValue[]) {
      const output = db.exec(query, values.length ? values : undefined).at(-1);
      const rows = output?.values.map((row) => Object.fromEntries(output.columns.map((k, i) => [k, row[i]]))) ?? [];
      return Object.assign(rows, {
        toArray: () => rows,
        rowsWritten: db.getRowsModified(),
        one() {
          if (rows.length !== 1) throw Error("本地数据异常");
          return rows[0];
        },
      });
    },
  };
}

type WarmSession = {
  generation: unknown;
  db: Database;
  pages: Uint8Array | undefined;
  busy: boolean;
  invalid: boolean;
};

const MAX_WARM_SESSIONS = 3;
const warmSessions = new Map<string, WarmSession>();

export function evictWarmSession(vaultName?: string) {
  if (!vaultName) return;
  const cur = warmSessions.get(vaultName);
  if (!cur) return;
  warmSessions.delete(vaultName);
  if (cur.busy) {
    cur.invalid = true;
  } else {
    try { cur.db.close(); } catch { /* ignore */ }
  }
}

function storeWarmSession(vaultName: string, session: WarmSession) {
  const existing = warmSessions.get(vaultName);
  if (existing && existing !== session) evictWarmSession(vaultName);
  if (!warmSessions.has(vaultName) && warmSessions.size >= MAX_WARM_SESSIONS) {
    for (const [k, v] of warmSessions) {
      if (!v.busy) {
        evictWarmSession(k);
        break;
      }
    }
  }
  warmSessions.set(vaultName, session);
}

/** Test inspection helper for verifying warm SQL.Database cache hits without redundant page loads. */
export function warmSessionGeneration(vaultName: string): unknown {
  return warmSessions.get(vaultName)?.generation;
}

async function openStore(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("vault");
    // Opening a suspended browser database may never fire an error. A late
    // connection must be closed without running work outside the library lock.
    const timer = setTimeout(() => {
      request.onsuccess = () => request.result.close();
      reject(Error("打开本机知识库超时，请重试"));
    }, 30000);
    request.onsuccess = () => { clearTimeout(timer); resolve(request.result); };
    request.onerror = () => { clearTimeout(timer); reject(request.error); };
  });
}

// Read the manifest and its pages in ONE readonly transaction. A different tab
// may be preparing a write, but IndexedDB only exposes a complete commit.
function readVault(database: IDBDatabase, keys: string[]) {
  // A suspended WebKit transaction can stop delivering request events
  // even after open() succeeded. Expire only reads, never race a commit.
  return new Promise<{ values: Map<string, unknown>; paged?: Uint8Array }>((resolve, reject) => {
    const tx = database.transaction("vault");
    const vault = tx.objectStore("vault");
    const requests = new Map([...new Set(keys)].map((key) => [key, vault.get(key)]));
    const sqliteReq = requests.get("sqlite");
    let pages: IDBRequest[] = [];
    // Enqueue synchronously in onsuccess. WebKit can auto-close the transaction
    // before an async continuation. Legacy stores contain sqlite bytes directly.
    if (sqliteReq) sqliteReq.onsuccess = () => {
      const size = sqliteReq.result;
      if (typeof size !== "number") return;
      try {
        if (!Number.isSafeInteger(size) || size <= 0) throw Error("本地数据库不完整");
        pages = Array.from({ length: Math.ceil(size / pageSize) }, (_, i) => vault.get("sqlite:" + i));
      } catch (error) { reject(error); tx.abort(); }
    };
    const timer = setTimeout(() => {
      reject(Error("读取本机知识库超时，请重试"));
      try { tx.abort(); } catch { /* already finished */ }
    }, 30000);
    tx.oncomplete = () => {
      clearTimeout(timer);
      try {
        const values = new Map<string, unknown>();
        for (const [key, request] of requests) {
          const value = request.result;
          values.set(
            key,
            value?.ardelvaBlobBytes instanceof ArrayBuffer && typeof value.type === "string"
              ? new Blob([value.ardelvaBlobBytes], { type: value.type })
              : value,
          );
        }
        const paged = pages.length ? joinPages(pages.map((page) => page.result), sqliteReq!.result) : undefined;
        if (paged) values.set("sqlite", paged);
        else if (values.get("sqlite") instanceof Uint8Array) {
          // Legacy single-entry sqlite buffer
        }
        resolve({ values, paged: paged ?? (values.get("sqlite") instanceof Uint8Array ? (values.get("sqlite") as Uint8Array) : undefined) });
      } catch (error) { reject(error); }
    };
    tx.onabort = () => {
      clearTimeout(timer);
      reject(tx.error ?? Error("读取本机知识库失败，请重试"));
    };
  });
}

export async function readReplica(user: string, keys: string[]) {
  if (!user || !navigator.locks) throw Error("当前浏览器无法安全打开本机知识库");
  const db = await openStore("ardelva.library." + user);
  try { return (await readVault(db, keys)).values; }
  finally { db.close(); }
}

export class StaleSnapshot extends Error {}

// SQLite 计算、附件读取都在锁外。每次读取都带上同一事务里的版本，
// 最后在短写锁内比较版本，旧快照只重算、绝不覆盖其他页面的提交。
export function browserStore(database: IDBDatabase, check: () => void): Store {
  let generation: unknown;
  let started = false;
  let previous: Uint8Array | undefined;
  let committed: { generation: unknown; pages: Uint8Array } | undefined;
  return {
    vaultName: database.name,
    seedSqlite(bytes) {
      previous = bytes;
    },
    lastCommit: () => committed,
    async read(key) {
      const { values, paged } = await readVault(database, [key, "generation"]);
      if (started && generation !== values.get("generation")) throw new StaleSnapshot();
      generation = values.get("generation");
      started = true;
      if (key === "sqlite") previous = paged;
      return values.get(key);
    },
    async readMany(keys) {
      const { values, paged } = await readVault(database, [...keys, "generation"]);
      if (started && generation !== values.get("generation")) throw new StaleSnapshot();
      generation = values.get("generation");
      started = true;
      if (keys.includes("sqlite")) previous = paged;
      return values;
    },
    async write(changes) {
      if (!started) await this.read("generation");
      const rawBytes = changes.get("sqlite");
      const sqliteBytes = rawBytes instanceof Uint8Array ? rawBytes : undefined;
      if (sqliteBytes) {
        for (const [i, page] of changedPages(previous, sqliteBytes)) changes.set("sqlite:" + i, page);
        changes.set("sqlite", sqliteBytes.length);
      }
      const nextGeneration = crypto.randomUUID();
      changes.set("generation", nextGeneration);
      // 兼容仍持有旧版写锁的页面。只在锁内创建事务，后续顺序由 IndexedDB 保证。
      const start = () => new Promise<void>((resolve, reject) => {
        check();
        const tx = database.transaction("vault", "readwrite");
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? Error("本机存储不可用"));
        const store = tx.objectStore("vault");
        const version = store.get("generation");
        version.onsuccess = () => {
          try {
            check();
            if (version.result !== generation) throw new StaleSnapshot();
            for (const [key, data] of changes) data == null ? store.delete(key) : store.put(data, key);
          } catch (e) { tx.abort(); reject(e); }
        };
      });
      const commit = async () => {
        const { finished } = await navigator.locks.request(database.name, () => ({ finished: start() }));
        await finished;
      };
      try { await commit(); }
      catch (error) {
        // Private WebKit profiles can reject Blob serialization. Only retry this
        // specific abort, rechecking generation and committing SQLite + files together.
        if (!(error instanceof Error) || !/preparing Blob\/File data/i.test(error.message)) throw error;
        let converted = false;
        for (const [key, data] of changes) if (data instanceof Blob) {
          changes.set(key, { ardelvaBlobBytes: await data.arrayBuffer(), type: data.type });
          converted = true;
        }
        if (!converted) throw error;
        await commit();
      }
      generation = nextGeneration;
      if (sqliteBytes) {
        previous = sqliteBytes;
        committed = { generation: nextGeneration, pages: sqliteBytes };
        // Evict any warm session not owned by the active executeLocalCore call;
        // executeLocalCore re-binds its own active session right after write() returns.
        const warm = warmSessions.get(database.name);
        if (warm && !warm.busy) evictWarmSession(database.name);
      } else {
        // Non-SQLite metadata write bumped generation; update warm session's generation if SQLite bytes are unchanged.
        const warm = warmSessions.get(database.name);
        if (warm && !warm.busy && !warm.invalid) warm.generation = nextGeneration;
      }
    },
  };
}

// Serialize read-modify-write across tabs. SQLite and changed attachments commit
// together. A quota error, stale writer or unsupported browser never falls back to HTTP.
export async function prepare(db: Database) {
  await deviceRequest(new Request("https://device.invalid/tables/_init"), sqlAdapter(db), {}, () => {}, "UTC");
}

export async function syncNativeTables(store: Store, send: (input: unknown) => Promise<unknown>) {
  const SQL = await getSqlEngine();
  const baseBytes = (await store.read("sqlite")) as Uint8Array | undefined;
  const db = new SQL.Database(baseBytes);
  let persistedPendingOp = false;
  try {
    await prepare(db);
    const hadPendingOp = sqlAdapter(db).exec("SELECT 1 FROM tbl_meta WHERE k = 'sync.pending_op'").toArray().length > 0;
    const result = await syncTables(sqlAdapter(db), send, false, {
      persistPendingOp: async (op) => {
        // 复用原生桥接 Store 的完整 sqlite+catalog+definitions 原子写契约：
        // 仅在同步前干净快照中写入 sync.pending_op，避免提前落盘半途下载的远端变更
        const metaDb = new SQL.Database(baseBytes);
        try {
          await prepare(metaDb);
          sqlAdapter(metaDb).exec("INSERT OR REPLACE INTO tbl_meta(k, v) VALUES('sync.pending_op', ?)", JSON.stringify(op));
          await commitLocal(store, metaDb, new Map<string, unknown>([["sqlite", metaDb.export()]]), true);
          persistedPendingOp = true;
        } finally {
          metaDb.close();
        }
      },
    });
    if (result.changed || hadPendingOp || persistedPendingOp) {
      await commitLocal(store, db, new Map<string, unknown>([["sqlite", db.export()]]), true);
    }
    const conflicts = sqlAdapter(db).exec("SELECT v FROM tbl_meta WHERE k LIKE 'conflict.%'").toArray()
      .map((row) => JSON.parse(String(row.v)));
    return { ...result, conflicts };
  } finally { db.close(); }
}

export async function executeLocalCore(
  store: Store,
  path: string,
  init: RequestInit,
  timeZone: string,
  apps?: Parameters<typeof deviceRequest>[6],
): Promise<{ response: Response; events: [string, string | null][] }> {
  const SQL = await getSqlEngine();
  const vaultName = store.vaultName;
  let session: WarmSession | null = null;
  let db: Database | null = null;
  let ownsUnpooledDb = true;

  if (vaultName) {
    const gen = await store.read("generation");
    const candidate = warmSessions.get(vaultName);
    if (gen !== undefined && candidate && !candidate.busy && !candidate.invalid && candidate.generation === gen) {
      candidate.busy = true;
      session = candidate;
      db = candidate.db;
      ownsUnpooledDb = false;
      store.seedSqlite?.(candidate.pages);
    } else {
      if (candidate && !candidate.busy) evictWarmSession(vaultName);
      const bytes = (await store.read("sqlite")) as Uint8Array | undefined;
      db = new SQL.Database(bytes);
      if (gen !== undefined) {
        session = { generation: gen, db, pages: bytes, busy: true, invalid: false };
        ownsUnpooledDb = false;
        storeWarmSession(vaultName, session);
      }
    }
  } else {
    const bytes = (await store.read("sqlite")) as Uint8Array | undefined;
    db = new SQL.Database(bytes);
  }

  const stateStamp = (target: Database) => {
    const tc = target.exec("SELECT total_changes()")[0]?.values[0]?.[0];
    const sv = target.exec("PRAGMA schema_version")[0]?.values[0]?.[0];
    return `${tc}:${sv}`;
  };
  const stampBefore = stateStamp(db);
  let committedSqlite = false;
  const writes = new Map<string, unknown>();
  const bucket = {
    async get(key: string, opts?: { range?: { offset: number; length: number } }) {
      const range = opts?.range;
      let blob: Blob | null | undefined;
      if (key.startsWith("remote/") && !writes.has(key)) {
        blob = await cachedRemoteBlob(vaultName, key, init, range);
      } else {
        blob = (writes.has(key) ? writes.get(key) : await store.read(key)) as Blob | undefined;
        if (blob && range) blob = blob.slice(range.offset, range.offset + range.length, blob.type);
      }
      return blob ? { httpMetadata: { contentType: blob.type }, body: blob.stream(), arrayBuffer: () => blob.arrayBuffer(), text: () => blob.text() } : null;
    },
    async put(key: string, data: BlobPart, meta?: { httpMetadata?: { contentType: string } }) {
      writes.set(key, new Blob([data], { type: meta?.httpMetadata?.contentType }));
    },
    async delete(keys: string | string[]) { for (const k of [keys].flat()) writes.set(k, null); },
  };
  const changes = new Map<string, Set<string | null>>();
  const recordChange = (kind: string, id?: string | null) => {
    let set = changes.get(kind);
    if (!set) { set = new Set(); changes.set(kind, set); }
    set.add(id ?? null);
  };
  const events: [string, string | null][] = [];
  let response: Response | undefined;
  let failed = false;
  try {
    const headers = new Headers(init.headers);
    const request = new Request("https://device.invalid" + path, {
      method: init.method,
      body: init.body,
      signal: init.signal,
      headers: {
        "content-type": headers.get("content-type") ?? "application/json",
        ...(headers.has("range") ? { range: headers.get("range")! } : {}),
      },
    });
    const calendarRead = request.method === "GET" && new URL(request.url).pathname === "/notes/_events";
    const cursor = () => db!.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cal_meta'").length
      ? db!.exec("SELECT v FROM cal_meta WHERE k='plan_cursor'")[0]?.values[0]?.[0]
      : undefined;
    const before = calendarRead ? cursor() : undefined;
    response = await deviceRequest(
      request,
      sqlAdapter(db!),
      bucket,
      (kind, id) => recordChange(kind, id),
      timeZone,
      store.nativePages,
      apps,
    );
    const appGenerateUsesLocalData = (() => {
      if (!apps || path !== "/light-apps/generate" || typeof init.body !== "string") return true;
      try {
        const parsed = JSON.parse(init.body) as { sources?: { tables?: unknown[]; activities?: unknown[] } };
        return !!(parsed?.sources?.tables?.length || parsed?.sources?.activities?.length);
      } catch {
        return true;
      }
    })();
    if (apps && response.ok && !changes.size) {
      // App-only changes do not dirty the personal table sync outbox.
      if (request.method !== "GET" && path !== "/light-apps/generate") {
        await store.write(new Map([["sqlite", db!.export()]]));
        committedSqlite = true;
      } else if (path !== "/light-apps/generate" || appGenerateUsesLocalData) {
        await store.read("generation");
      }
    } else if (calendarRead && response.ok && !changes.size && !writes.size) {
      if (cursor() !== before) {
        await store.write(new Map([["sqlite", db!.export()]]));
        committedSqlite = true;
      } else {
        await store.read("generation"); // Recheck concurrent commits even on a hot query.
      }
    } else if (response.ok && (changes.size || writes.size || (!["GET", "HEAD"].includes(request.method) && !path.startsWith("/tables")))) {
      // One durable, coalesced outbox per library. The payload is already
      // committed in SQLite/blob pages. Never replay raw UI commands.
      if (!store.nativePages) {
        const pending = Number((await store.read("replica.pending")) ?? 0);
        writes.set("replica.pending", pending + 1);
      }
      writes.set("sqlite", db!.export());
      await commitLocal(store, db!, writes, path.startsWith("/tables") || changes.has("tables"));
      committedSqlite = true;
      for (const [kind, ids] of changes) {
        if (ids.has(null) || ids.size > 8) events.push([kind, null]);
        else for (const id of ids) events.push([kind, id]);
      }
    }
    return { response, events };
  } catch (e) {
    failed = true;
    // Replaying a mutating/billable request could charge for a second model/search call;
    // read-only GET requests can safely rethrow StaleSnapshot to auto-retry in withLibrary.
    if (apps && (init.method ?? "GET").toUpperCase() !== "GET" && e instanceof StaleSnapshot) {
      response = Response.json({ error: "本地表格已改变，请重新选择" }, { status: 409 });
      return { response, events: [] };
    }
    throw e;
  } finally {
    const latest = store.lastCommit?.();
    const sqlMutated = !committedSqlite && db ? stateStamp(db) !== stampBefore : false;
    if (ownsUnpooledDb) {
      if (vaultName && !failed && committedSqlite && latest && db) {
        storeWarmSession(vaultName, { generation: latest.generation, db, pages: latest.pages, busy: false, invalid: false });
      } else {
        db?.close();
      }
    } else if (session && vaultName) {
      if (!failed && !session.invalid && committedSqlite && latest) {
        session.generation = latest.generation;
        session.pages = latest.pages;
        session.busy = false;
      } else if (!failed && !session.invalid && response?.ok && !sqlMutated && !committedSqlite) {
        session.busy = false;
      } else {
        session.busy = false;
        if (warmSessions.get(vaultName) === session) warmSessions.delete(vaultName);
        try { session.db.close(); } catch { /* ignore */ }
      }
    }
  }
}

export async function commitLocal(store: Store, db: Database, writes: Map<string, unknown>, includeTables: boolean) {
  const catalog = includeTables
    ? await (await deviceRequest(new Request("https://device.invalid/tables?active=1"), sqlAdapter(db), {}, () => {}, "UTC")).text()
    : undefined;
  let definitions: Record<string, string> | undefined;
  if (catalog) {
    const { tables } = JSON.parse(catalog) as { tables: TableMeta[] };
    const keys = tables.map((t) => t.id + ".table.json");
    definitions = Object.fromEntries(tables.map((t) => [t.id, JSON.stringify(tableDocument(t))]));
    // Batch-read manifest definitions and all table JSON documents in a single IndexedDB transaction when supported.
    const existing = store.readMany
      ? await store.readMany(["definitions", ...keys])
      : new Map<string, unknown>(await Promise.all(["definitions", ...keys].map(async (k) => [k, await store.read(k)] as const)));
    const before = (existing.get("definitions") as string[] | undefined) ?? [];
    const keep = new Set(keys);
    for (const key of before) if (!keep.has(key)) writes.set(key, null);
    for (const [id, description] of Object.entries(definitions)) {
      const key = id + ".table.json";
      if (existing.get(key) !== description) writes.set(key, description);
    }
    writes.set("definitions", keys);
  }
  await store.write(writes, catalog, definitions);
}

export async function withLibrary<T>(user: string, work: (store: Store) => Promise<T>, check = () => {}) {
  if (!user || !navigator.locks) throw Error("当前浏览器无法安全打开本机知识库");
  const db = await openStore("ardelva.library." + user);
  try {
    for (;;) {
      check();
      try { return await work(browserStore(db, check)); }
      catch (e) { if (!(e instanceof StaleSnapshot)) throw e; }
    }
  } finally { db.close(); }
}

/// 只登记在本机、内容留在服务器的大附件（同步时超过大小的不下载，blob_key 为 remote/<id>/<hash>）：
/// 读的时候带着这次请求的登录信息向服务器要那一版（hash 不符时服务器答 409，不会拿到别的版本）。
/// 地址带 v=hash：服务器给长期缓存，浏览器存在自己的 HTTP 缓存里，再打开不用重新下载
async function remoteBlob(key: string, init: RequestInit, range?: { offset: number; length: number }): Promise<Blob | null> {
  const [, id, hash] = key.split("/");
  const headers = new Headers();
  for (const [k, v] of new Headers(init.headers)) if (/^(authorization|x-ardelva(-.*)?)$/i.test(k)) headers.set(k, v);
  if (range) headers.set("range", `bytes=${range.offset}-${range.offset + range.length - 1}`);
  let res: Response;
  try {
    res = await fetch("/api/notes/raw?" + new URLSearchParams({ id, hash, v: hash, download: "1" }), { headers, signal: init.signal });
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new Error("这个附件只在服务器上，联网后才能打开");
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(res.status === 409 ? "附件已更新，稍后同步完再打开" : "读取服务器上的附件失败");
  if (range) {
    const blob = await res.blob();
    return res.status !== 206 ? blob.slice(range.offset, range.offset + range.length, blob.type) : blob;
  }
  // 整份下载：边收边报告进度（界面显示「正在从服务器下载 x / y」）
  const total = Number(res.headers.get("content-length")) || null;
  const type = res.headers.get("content-type") || "";
  if (!res.body) return res.blob();
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let loaded = 0, last = 0;
  reportRemoteProgress({ id, loaded, total });
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.byteLength;
    if (Date.now() - last > 250) { last = Date.now(); reportRemoteProgress({ id, loaded, total }); }
  }
  reportRemoteProgress({ id, loaded, total, done: true });
  return new Blob(parts as BlobPart[], { type });
}

/// 整份取过的服务器附件存进浏览器的 Cache Storage（按知识库分开，键里有 hash，新版本不会读到旧的）：
/// 演示文稿这类要整份读的文件，第二次打开不用再下载。浏览器空间不够时会自己清掉，清掉了就再向服务器要
async function cachedRemoteBlob(vault: string | undefined, key: string, init: RequestInit, range?: { offset: number; length: number }) {
  const cache = vault && typeof caches !== "undefined" ? await caches.open(vault + ".remote").catch(() => null) : null;
  const url = "/remote-cache/" + key;
  const hit = await cache?.match(url).catch(() => undefined);
  if (hit) {
    const blob = await hit.blob();
    return range ? blob.slice(range.offset, range.offset + range.length, blob.type) : blob;
  }
  const blob = await remoteBlob(key, init, range);
  if (blob && cache && !range) {
    const id = key.split("/")[1];
    for (const old of await cache.keys().catch(() => [])) if (new URL(old.url).pathname.startsWith("/remote-cache/remote/" + id + "/")) await cache.delete(old);
    await cache.put(url, new Response(blob, { headers: { "content-type": blob.type || "application/octet-stream" } })).catch(() => {});
  }
  return blob;
}

export async function localRequestCore(user: string, path: string, init: RequestInit, timeZone: string) {
  // Only the manifest and note body are pure SQLite reads. Other routes may
  // fetch blobs or seed data, so keep them on the serialized path.
  if ((init.method ?? "GET") === "GET" && /^\/notes(?:\/file)?(?:\?|$)/.test(path)) {
    if (!user || !navigator.locks) throw Error("当前浏览器无法安全打开本机知识库");
    const vaultName = "ardelva.library." + user;
    const idb = await openStore(vaultName);
    let gen: unknown;
    let snapshotBytes: Uint8Array | undefined;
    try {
      const genOnly = await readVault(idb, ["generation"]);
      gen = genOnly.values.get("generation");
      const warm = warmSessions.get(vaultName);
      if (!(gen !== undefined && warm && !warm.busy && !warm.invalid && warm.generation === gen)) {
        const full = await readVault(idb, ["sqlite", "generation"]);
        gen = full.values.get("generation");
        snapshotBytes = full.values.get("sqlite") as Uint8Array | undefined;
      }
    } finally {
      idb.close();
    }
    return executeLocalCore(
      {
        vaultName: gen !== undefined ? vaultName : undefined,
        async read(key) {
          if (key === "generation") return gen;
          if (key !== "sqlite") throw Error("只读快照不包含附件");
          return snapshotBytes;
        },
        async write() { throw Error("不能修改只读快照"); },
      },
      path,
      init,
      timeZone,
    );
  }
  return withLibrary(user, (store) => executeLocalCore(store, path, init, timeZone));
}
