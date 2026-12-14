// 按行的三方合并（diff3）：两台设备从同一个版本（base）各自改了同一篇笔记时，
// 改的是不同的段落就自动合并；改到了同一处（或紧挨着）就算冲突，由调用方生成冲突副本，不悄悄覆盖。

/// 一处改动：把 base 的 [start, end) 行换成 lines
interface Hunk { start: number; end: number; lines: string[] }

/// Myers 差分（O((N+M)·D)），返回 a → b 的改动
export function diffLines(a: string[], b: string[]): Hunk[] {
  // 先去掉相同的开头和结尾：大多数修改只动一小段，剩下的部分很短
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const hunks = myers(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf));
  return hunks.map((h) => ({ start: h.start + pre, end: h.end + pre, lines: h.lines }));
}

/// 回溯记录最多保存多少个整数（约 32 MB）。差异大到超过时整段当作一处修改，不至于耗尽内存
const MAX_TRACE = 8_000_000;

function myers(a: string[], b: string[]): Hunk[] {
  const n = a.length, m = b.length, max = n + m;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0) return [{ start: 0, end: n, lines: b }];
  const v = new Int32Array(2 * max + 2);
  // 第 d 步只用到 k ∈ [-d, d]，只保存这一段（下标 k + d）
  const trace: Int32Array[] = [];
  let kept = 0;
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    kept += 2 * d + 1;
    if (kept > MAX_TRACE) return [{ start: 0, end: n, lines: b }];
    trace.push(v.slice(max - d, max + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[k - 1 + max] < v[k + 1 + max]) ? v[k + 1 + max] : v[k - 1 + max] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[k + max] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  // 回溯出对齐的行对
  const pairs: [number, number][] = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const vv = trace[d];
    const at = (k: number) => vv[k + d];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const px = at(prevK), py = px - prevK;
    while (x > px && y > py) { pairs.push([x - 1, y - 1]); x--; y--; }
    if (d > 0) { x = px; y = py; }
  }
  while (x > 0 && y > 0) { pairs.push([x - 1, y - 1]); x--; y--; }
  pairs.reverse();
  // 相邻两个对齐行之间的就是改动
  const hunks: Hunk[] = [];
  let ai = 0, bi = 0;
  for (const [pa, pb] of [...pairs, [n, m] as [number, number]]) {
    if (pa > ai || pb > bi) hunks.push({ start: ai, end: pa, lines: b.slice(bi, pb) });
    ai = pa + 1; bi = pb + 1;
  }
  return hunks;
}

/// 同一处两边各插入的行合在一起：一份是另一份的开头时取长的那份，否则先 a 后 b（中间的空行不重复）
function insertBoth(a: string[], b: string[]): string[] {
  const starts = (x: string[], y: string[]) => y.length <= x.length && y.every((l, k) => x[k] === l);
  if (starts(a, b)) return a;
  if (starts(b, a)) return b;
  const a2 = [...a];
  while (a2.length && a2[a2.length - 1].trim() === "" && b.length && b[0].trim() === "") a2.pop();
  return [...a2, ...b];
}

/// 两边插入的行像是同一段话的不同版本（一行是另一行的开头，比如写到一半和写完的）：不能都留下，按冲突处理
function versionsOfSameText(a: string[], b: string[]): boolean {
  const xs = a.map((l) => l.trim()).filter((l) => l.length >= 2);
  const ys = b.map((l) => l.trim()).filter((l) => l.length >= 2);
  return xs.some((x) => ys.some((y) => x.startsWith(y) || y.startsWith(x)));
}

export type MergeResult = { ok: true; text: string } | { ok: false };

/// 三方合并。ours、theirs 都从 base 改来；两边的改动不重叠时合并成功
export function merge3(base: string, ours: string, theirs: string): MergeResult {
  if (ours === theirs) return { ok: true, text: ours };
  if (base === ours) return { ok: true, text: theirs };
  if (base === theirs) return { ok: true, text: ours };
  // Concurrent first journal: infer a base only for identical templates with
  // independent checklist additions. Ordinary prose and changed headings still conflict.
  if (!base && /^## (?:TODAY|Jottings|随手记|今日要事|今日待办)\s*$/im.test(ours)) {
    const skeleton = (s:string) => s.split("\n").filter(l => !/^- \[ \] \S/.test(l)).join("\n");
    const common = skeleton(ours);
    if (common !== ours && common !== theirs && common === skeleton(theirs)) base = common;
  }
  const b = base.split("\n");
  const ha = diffLines(b, ours.split("\n"));
  const hb = diffLines(b, theirs.split("\n"));
  const out: string[] = [];
  let pos = 0, i = 0, j = 0;
  // 两处改动重叠或紧挨着（共用边界）都算冲突：紧挨着的两行改动语义上往往相关
  const touches = (x: Hunk, y: Hunk) => x.start <= y.end && y.start <= x.end;
  while (i < ha.length || j < hb.length) {
    const x = ha[i], y = hb[j];
    let h: Hunk;
    if (x && y && touches(x, y)) {
      // 两边做了完全相同的改动：取一份
      if (x.start === y.start && x.end === y.end && x.lines.join("\n") === y.lines.join("\n")) { h = x; i++; j++; }
      // 两边都只是在同一个位置插入新行（比如手机上在手帐末尾记了一条，同时服务器把首页说的话记进随心聊）：
      // 谁也没删改原有内容，两份都留下：先 ours（服务器上已有的），再 theirs（这次上传的）
      else if (x.start === x.end && y.start === y.end && x.start === y.start && !versionsOfSameText(x.lines, y.lines)) { h = { start: x.start, end: x.end, lines: insertBoth(x.lines, y.lines) }; i++; j++; }
      else return { ok: false };
    } else if (x && (!y || x.start < y.start)) { h = x; i++; }
    else { h = y!; j++; }
    out.push(...b.slice(pos, h.start), ...h.lines);
    pos = h.end;
  }
  out.push(...b.slice(pos));
  return { ok: true, text: out.join("\n") };
}

// MARK: 合并冲突副本

/// 比较用：去掉每行首尾空白、合并连续空白
const norm = (lines: string[]) => lines.map((l) => l.trim()).filter(Boolean).join(" ").replace(/\s+/g, " ");
/// line 是 others 里某一行写到一半的样子（或者一样）
const partialOf = (line: string, others: string[]) => {
  const x = line.trim();
  return x.length > 0 && others.some((o) => o.trim().startsWith(x));
};

/// 把一份冲突副本并回原文（同一篇在两处写出的不同版本，多半是同一个人接着写的）：
/// - 副本里多出来的行补进来（只是原文某一行写到一半的不补）
/// - 同一处两边不一样：一边是另一边写到一半的（或者被包含）取完整的那份，否则两份都留下（原文在前）
/// - 副本里少了的行（删掉的）原文照留，不丢内容
export function absorbCopy(original: string, copy: string): string {
  const o = original.split("\n");
  const out: string[] = [];
  let pos = 0;
  for (const h of diffLines(o, copy.split("\n"))) {
    out.push(...o.slice(pos, h.start));
    const mine = o.slice(h.start, h.end);
    const near = [...mine, ...o.slice(Math.max(0, h.start - 1), h.start), ...o.slice(h.end, h.end + 1)];
    const theirs = h.lines.filter((l) => !l.trim() || !partialOf(l, near));
    if (!theirs.some((l) => l.trim())) out.push(...mine);
    else if (!mine.some((l) => l.trim())) out.push(...mine, ...theirs);
    else {
      const a = norm(mine), b = norm(h.lines);
      if (b.startsWith(a) || b.includes(a)) out.push(...h.lines);
      else if (a.startsWith(b) || a.includes(b)) out.push(...mine);
      else out.push(...mine, ...theirs);
    }
    pos = h.end;
  }
  out.push(...o.slice(pos));
  return out.join("\n");
}

/// 依次把几份副本并回原文（按副本名里的时间从早到晚，后面的通常写得更完整）
export function absorbCopies(original: string, copies: { path: string; content: string }[]): string {
  return [...copies].sort((a, b) => a.path.localeCompare(b.path)).reduce((acc, c) => absorbCopy(acc, c.content), original);
}
