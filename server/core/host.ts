// 规则包向 App 要东西（读写笔记文件等和本机有关的事）：App 在全局放一个 ArdelvaHost.call(名字, JSON 参数数组) → JSON 结果
//（Swift 那一侧是 JSCore.provide，见 Ardelva/Core/JSCore.swift；测试里由 test/core 顶替）。
// 调用是同步的：JavaScriptCore 里没有事件循环，需要等待的事（网络）由 App 先做好再传进来。
type Host = { call(name: string, argsJSON: string): string };

export function host<T>(name: string, ...args: unknown[]): T {
  const h = (globalThis as unknown as { ArdelvaHost?: Host }).ArdelvaHost;
  if (!h) throw new Error(`host is not available: ${name}`);
  const r = JSON.parse(h.call(name, JSON.stringify(args))) as { ok?: T; error?: string };
  if (r.error !== undefined) throw new Error(`${name}: ${r.error}`);
  return r.ok as T;
}
