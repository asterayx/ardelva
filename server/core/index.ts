// ArdelvaCore.js 的入口：在全局挂一个 ArdelvaCore，App 用 JSON 字符串调用（见 Ardelva/Shared/JSCore.swift）。
//   ArdelvaCore.call("todo.parse", "[\"- [ ] 买菜\"]")  →  "{\"ok\":[…]}"  或  "{\"error\":\"…\"}"
// 用 JSON 字符串而不是直接传对象：两边的类型（Swift 的 Codable、这里的接口）只在这一处对接，
// 测试时在 Linux 上用 jsc 或 Node 也能一模一样地调用。
import { methods } from "./methods";

const table = methods as unknown as Record<string, (...args: unknown[]) => unknown>;

function call(name: string, argsJSON: string): string {
  try {
    const fn = Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined;
    if (!fn) return JSON.stringify({ error: `unknown method: ${name}` });
    const args = JSON.parse(argsJSON) as unknown[];
    const result = fn(...args);
    return JSON.stringify({ ok: result === undefined ? null : result });
  } catch (e) {
    return JSON.stringify({ error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
  }
}

(globalThis as unknown as { ArdelvaCore: unknown }).ArdelvaCore = { call, methods: Object.keys(table) };
