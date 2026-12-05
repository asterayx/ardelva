// 按行比较两段文字（LCS），给 AI 编辑预览用。iOS 有同样的实现（Ardelva/Notes/LineDiff.swift）
export type DiffLine = { kind: "same" | "add" | "del"; text: string };

export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a.split("\n"), y = b.split("\n");
  // 去掉相同的头尾，只对中间做 LCS
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  const xm = x.slice(s, x.length - e), ym = y.slice(s, y.length - e);
  const out: DiffLine[] = x.slice(0, s).map((t) => ({ kind: "same", text: t }));
  const n = xm.length, m = ym.length;
  if (n * m > 4_000_000) {
    // 太大就不细比：整段删掉、整段加上
    out.push(...xm.map((t) => ({ kind: "del" as const, text: t })), ...ym.map((t) => ({ kind: "add" as const, text: t })));
  } else {
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      dp[i][j] = xm[i] === ym[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && xm[i] === ym[j]) { out.push({ kind: "same", text: xm[i] }); i++; j++; }
      else if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) { out.push({ kind: "del", text: xm[i] }); i++; }
      else { out.push({ kind: "add", text: ym[j] }); j++; }
    }
  }
  out.push(...x.slice(x.length - e).map((t) => ({ kind: "same" as const, text: t })));
  return out;
}

/// 预览：改动的行前后各留 context 行，中间省略的用 { kind: "skip", count }
export type DiffChunk = DiffLine | { kind: "skip"; count: number };
export function compactDiff(lines: DiffLine[], context = 2): DiffChunk[] {
  const keep = lines.map(() => false);
  lines.forEach((l, i) => {
    if (l.kind === "same") return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true;
  });
  const out: DiffChunk[] = [];
  let skipped = 0;
  lines.forEach((l, i) => {
    if (keep[i]) { if (skipped) out.push({ kind: "skip", count: skipped }); skipped = 0; out.push(l); }
    else skipped++;
  });
  if (skipped) out.push({ kind: "skip", count: skipped });
  return out;
}

/// 按 Markdown 块（空行分隔；代码块、开头的属性整块）切开，给「效果」预览用
export function mdBlocks(text: string): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  const flush = () => { if (cur.length) out.push(cur.join("\n")); cur = []; };
  let i = 0;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) { out.push(lines.slice(0, end + 1).join("\n")); i = end + 1; }
  }
  for (; i < lines.length; i++) {
    const l = lines[i];
    const f = /^\s*(```+|~~~+)/.exec(l)?.[1];
    if (fence) { cur.push(l); if (f && f[0] === fence[0] && f.length >= fence.length) { fence = null; flush(); } continue; }
    if (f) { flush(); fence = f; cur.push(l); continue; }
    if (!l.trim()) { flush(); continue; }
    cur.push(l);
  }
  flush();
  return out;
}

/// 按块比较；改动前后各留 context 块
export function blockDiff(a: string, b: string, context = 1): DiffChunk[] {
  const enc = (blocks: string[]) => blocks.map((x) => x.replace(/\n/g, "\u0000")).join("\n");
  const lines = lineDiff(enc(mdBlocks(a)), enc(mdBlocks(b))).map((l) => ({ ...l, text: l.text.replace(/\u0000/g, "\n") }));
  return compactDiff(pairUp(lines), context);
}

/// 连续的一段改动里，删掉的块和新的块一对一交替排列（旧的紧跟着新的，方便对照）
export function pairUp(lines: DiffLine[]): DiffLine[] {
  const out: DiffLine[] = [];
  let dels: DiffLine[] = [], adds: DiffLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
      if (dels[i]) out.push(dels[i]);
      if (adds[i]) out.push(adds[i]);
    }
    dels = []; adds = [];
  };
  for (const l of lines) {
    if (l.kind === "del") dels.push(l);
    else if (l.kind === "add") adds.push(l);
    else { flush(); out.push(l); }
  }
  flush();
  return out;
}
