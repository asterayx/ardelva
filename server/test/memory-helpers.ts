// 记忆系统测试用的替身：node:sqlite 实现的 SqlStorage、本地 /embeddings 和 /rerank 模拟服务
import { DatabaseSync } from "node:sqlite";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

type Value = ArrayBuffer | string | number | null;

/// 把 node:sqlite 包装成 Durable Object 的 SqlStorage 接口（exec 返回带 toArray / one / raw 的游标）
export function fakeSql(): SqlStorage {
  const db = new DatabaseSync(":memory:");
  const toNode = (v: unknown): unknown => {
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (typeof v === "boolean") return v ? 1 : 0;
    if (v === undefined) return null;
    return v;
  };
  const fromNode = (v: unknown): Value => {
    if (v instanceof Uint8Array) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer;
    if (typeof v === "bigint") return Number(v);
    return v as Value;
  };
  const exec = (query: string, ...bindings: unknown[]) => {
    if (bindings.length > 100) {
      throw new Error(`Durable Object SQLite allows at most 100 bound parameters, got ${bindings.length}`);
    }
    // SqlStorage.exec 支持一批建表语句，node:sqlite prepare 只执行第一条。
    if (!bindings.length && /^\s*CREATE\s/i.test(query) && /;\s*CREATE\s/i.test(query)) {
      db.exec(query);
      query = "SELECT 1 WHERE 0";
    }
    const stmt = db.prepare(query);
    const raw = stmt.all(...(bindings.map(toNode) as never[])) as Record<string, unknown>[];
    const rows = raw.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, fromNode(v)]))) as Record<string, Value>[];
    const cols = stmt.columns().map((c) => c.name);
    let i = 0;
    return {
      toArray: () => rows,
      one: () => {
        if (rows.length !== 1) throw new Error(`Expected exactly one result from SQL query, but got ${rows.length}.`);
        return rows[0];
      },
      raw: () => rows.map((r) => cols.map((c) => r[c]))[Symbol.iterator](),
      next: () => (i < rows.length ? { done: false, value: rows[i++] } : { done: true, value: undefined }),
      [Symbol.iterator]: () => rows[Symbol.iterator](),
      columnNames: cols,
      rowsRead: rows.length,
      rowsWritten: 0,
      close: () => {},
    };
  };
  return { exec, databaseSize: 0 } as unknown as SqlStorage;
}

// MARK: 模拟检索服务

/// 和服务端 KeywordScorer 同样的切词：中文二元组 + 英文单词
export function grams(s: string): string[] {
  const out: string[] = [];
  let prev: string | null = null;
  let word = "";
  for (const ch of s.toLowerCase()) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x3400 && cp <= 0x9fff) {
      if (word) { out.push(word); word = ""; }
      if (prev) out.push(prev + ch);
      prev = ch;
    } else if (/[\p{L}\p{N}]/u.test(ch)) {
      prev = null;
      word += ch;
    } else {
      prev = null;
      if (word) { out.push(word); word = ""; }
    }
  }
  if (word) out.push(word);
  return out;
}

// 常见的虚词不参与向量，避免「用户」这类词让所有文本都相似
const STOP = new Set(["用户", "助理", "一个", "什么", "我的", "是什"]);

/// 确定性的假向量：二元组哈希到 256 维（未归一化，服务端会归一化）
export function fakeVector(text: string, dims = 256): number[] {
  const v = new Array<number>(dims).fill(0);
  for (const g of grams(text)) {
    if (STOP.has(g)) continue;
    let h = 2166136261;
    for (let i = 0; i < g.length; i++) h = Math.imul(h ^ g.charCodeAt(i), 16777619) >>> 0;
    v[h % dims] += 1;
  }
  v[dims - 1] += 0.01; // 避免零向量
  return v;
}

export const QWEN_EMB_PREFIX = /^Instruct: [^\n]*\nQuery:/;

export interface MockState {
  embedDown: boolean;
  rerankDown: boolean;
  /// 下一次 /embeddings 先返回一次 503（测试重试）
  embedFailOnce: boolean;
  embedCalls: { auth: string | null; input: string[]; model: string }[];
  rerankCalls: { auth: string | null; query: string; documents: string[]; top_n?: number }[];
  dims: number;
  /// 回应前先等多少毫秒（测试检索每一步的时限）
  embedDelayMs?: number;
  rerankDelayMs?: number;
}

export interface MockServer {
  url: string;
  state: MockState;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s));
  });
}

/// 重排打分：查询的二元组有多少出现在文档里
function relevance(query: string, doc: string): number {
  const q = [...new Set(grams(query).filter((g) => !STOP.has(g)))];
  if (q.length === 0) return 0;
  const d = new Set(grams(doc));
  return q.filter((g) => d.has(g)).length / q.length;
}

export async function startMockServer(): Promise<MockServer> {
  const state: MockState = {
    embedDown: false, rerankDown: false, embedFailOnce: false, embedCalls: [], rerankCalls: [], dims: 256,
  };
  const server: Server = createServer(async (req, res) => {
    const body = await readBody(req);
    const send = (status: number, obj: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const auth = (req.headers["authorization"] as string | undefined) ?? null;
    if (req.url === "/v1/embeddings" && req.method === "POST") {
      if (state.embedDelayMs) await new Promise((r) => setTimeout(r, state.embedDelayMs));
      if (state.embedDown) return send(503, { error: "down" });
      if (state.embedFailOnce) { state.embedFailOnce = false; return send(503, { error: "busy" }); }
      const b = JSON.parse(body);
      state.embedCalls.push({ auth, input: b.input, model: b.model });
      // 打乱顺序返回，验证按 index 排序
      const data = (b.input as string[]).map((t, index) => ({
        index, object: "embedding", embedding: fakeVector(t.replace(QWEN_EMB_PREFIX, ""), state.dims),
      })).reverse();
      return send(200, { object: "list", data, model: b.model });
    }
    if (req.url === "/v1/rerank" && req.method === "POST") {
      if (state.rerankDelayMs) await new Promise((r) => setTimeout(r, state.rerankDelayMs));
      if (state.rerankDown) return send(500, { error: "down" });
      const b = JSON.parse(body);
      state.rerankCalls.push({ auth, query: b.query, documents: b.documents, top_n: b.top_n });
      let q: string = b.query;
      const qi = q.indexOf("<Query>: ");
      if (qi >= 0) q = q.slice(qi + 9);
      const results = (b.documents as string[]).map((d, index) => {
        const doc = d.replace(/^<Document>: /, "").replace(/<\|im_end\|>[\s\S]*$/, "");
        return { index, relevance_score: relevance(q, doc) };
      }).sort((x, y) => y.relevance_score - x.relevance_score);
      return send(200, { results });
    }
    send(404, { error: "no route" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
