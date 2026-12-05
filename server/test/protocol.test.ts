// 协议一致性：iOS 的 Codable 结构（Ardelva/Cloud/CloudModels.swift）与 src/protocol.ts 的类型对得上。
// - Swift 里的每个存储属性，TS 类型里都要有同名字段（否则是拼错了，或者服务器已经不发了）
// - Swift 解码的结构（Decodable）里不可选的属性，TS 里也必须是必有、不为 null 的（否则解码会失败）
// - Swift 编码发给服务器的结构（Encodable），TS 里必有的字段 Swift 也要有
// 改了任一边的字段，这里会提醒另一边一起改。
// 运行：npx tsx --test test/protocol.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const root = new URL("..", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), "utf8");

// MARK: TS 一侧

interface Field { optional: boolean; nullable: boolean }

function tsTypes(): Map<string, Map<string, Field>> {
  const src = ts.createSourceFile("protocol.ts", read("src/protocol.ts"), ts.ScriptTarget.Latest, true);
  const out = new Map<string, Map<string, Field>>();
  const members = (list: ts.NodeArray<ts.TypeElement>) => {
    const m = new Map<string, Field>();
    for (const el of list) {
      if (!ts.isPropertySignature(el) || !el.name) continue;
      const t = el.type?.getText(src) ?? "";
      m.set(el.name.getText(src), { optional: !!el.questionToken, nullable: /\bnull\b|\bunknown\b/.test(t) });
    }
    return m;
  };
  src.forEachChild((n) => {
    if (ts.isInterfaceDeclaration(n)) out.set(n.name.text, members(n.members));
    else if (ts.isTypeAliasDeclaration(n) && ts.isTypeLiteralNode(n.type)) out.set(n.name.text, members(n.type.members));
  });
  return out;
}

// MARK: Swift 一侧

interface SwiftStruct { conforms: string; props: Map<string, { optional: boolean }> }

/// 取顶层 struct 和嵌套一层的 struct（写成 外层.内层）里的存储属性；计算属性（带 { ）不算
function swiftStructs(code: string): Map<string, SwiftStruct> {
  const out = new Map<string, SwiftStruct>();
  const lines = code.split("\n");
  const stack: { name: string | null; depth: number }[] = [];
  let depth = 0;
  for (const raw of lines) {
    const line = raw.replace(/\/\/.*$/, "");
    const m = line.match(/^\s*(?:private\s+|fileprivate\s+)?struct\s+(\w+)(?:<[^>]*>)?\s*:\s*([^{]+)\{/);
    const owner = stack.at(-1);
    if (m) {
      const name = owner?.name ? `${owner.name}.${m[1]}` : m[1];
      out.set(name, { conforms: m[2], props: new Map() });
      stack.push({ name, depth });
    } else if (owner?.name && depth === owner.depth + 1) {
      const p = line.match(/^\s*(?:private\(set\)\s+)?(?:var|let)\s+(\w+)\s*(?::\s*([^={]+?))?\s*(=[^{]*)?(\{.*)?$/);
      if (p && !p[4]) out.get(owner.name)!.props.set(p[1], { optional: (p[2] ?? "").trim().endsWith("?") || !!p[3] });
    }
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (stack.length && depth === stack.at(-1)!.depth) stack.pop();
      }
    }
  }
  return out;
}

// MARK: 对照表：Swift 结构 → TS 类型

const PAIRS: Record<string, string> = {
  CloudAttachment: "Attachment",
  CloudMessage: "ChatMessage",
  CloudConversation: "Conversation",
  PendingCall: "PendingCall",
  CloudRunRecord: "RunRecord",
  CloudHelloAck: "HelloAck",
  CloudClientCallEvent: "ClientCallEvent",
  CloudRunEvent: "RunEvent",
  CloudToolResultBody: "ToolResultBody",
  CloudApprovalBody: "ApprovalBody",
  ClientToolSpec: "ClientToolSpec",
  CloudHello: "HelloMessage",
  "CloudHello.Device": "DeviceInfo",
  CloudNoteMeta: "NoteMeta",
  CloudNoteChanges: "NoteChanges",
  CloudNoteSaveBody: "NoteSaveBody",
  CloudNoteSaveResult: "NoteSaveResult",
};

const T = tsTypes();
const S = swiftStructs(read("../Ardelva/Cloud/CloudModels.swift"));

test("对照表里的类型两边都存在", () => {
  for (const [sw, t] of Object.entries(PAIRS)) {
    assert.ok(S.has(sw), `CloudModels.swift 里找不到 struct ${sw}`);
    assert.ok(T.has(t), `protocol.ts 里找不到 ${t}`);
  }
});

for (const [sw, tn] of Object.entries(PAIRS)) {
  test(`${sw} ↔ ${tn}`, () => {
    const s = S.get(sw)!, t = T.get(tn)!;
    const decodes = /\b(Decodable|Codable)\b/.test(s.conforms);
    const encodes = /\b(Encodable|Codable)\b/.test(s.conforms);
    for (const [name, p] of s.props) {
      const f = t.get(name);
      assert.ok(f, `${sw}.${name} 在 ${tn} 里没有`);
      if (decodes && !p.optional) {
        assert.ok(!f.optional && !f.nullable, `${sw}.${name} 在 Swift 里不可选，但 ${tn}.${name} 可能缺少或为 null：解码会失败`);
      }
    }
    // 只解码部分字段的结构不要求齐全；发给服务器的结构要带上服务器必需的字段
    if (encodes && !decodes) {
      for (const [name, f] of t) {
        if (!f.optional && !f.nullable) assert.ok(s.props.has(name), `${tn}.${name} 是必需字段，${sw} 没有`);
      }
    }
  });
}
