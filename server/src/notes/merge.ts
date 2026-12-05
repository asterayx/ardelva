// 按行的三方合并（diff3）：两台设备从同一个版本（base）各自改了同一篇笔记时，
// 改的是不同的段落就自动合并；改到了同一处（或紧挨着）就算冲突，由调用方生成冲突副本，不悄悄覆盖。

/// 一处改动：把 base 的 [start, end) 行换成 lines
interface Hunk { start: number; end: number; lines: string[] }

/// Myers 差分（O((N+M)·D)），返回 a → b 的改动
export function diffLines(a: string[], b: string[]): Hunk[] {
  const n = a.length, m = b.length, max = n + m;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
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
    const k = x - y;
    const prevK = k === -d || (k !== d && vv[k - 1 + max] < vv[k + 1 + max]) ? k + 1 : k - 1;
    const px = vv[prevK + max], py = px - prevK;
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

export type MergeResult = { ok: true; text: string } | { ok: false };

/// 三方合并。ours、theirs 都从 base 改来；两边的改动不重叠时合并成功
export function merge3(base: string, ours: string, theirs: string): MergeResult {
  if (ours === theirs) return { ok: true, text: ours };
  if (base === ours) return { ok: true, text: theirs };
  if (base === theirs) return { ok: true, text: ours };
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
      else return { ok: false };
    } else if (x && (!y || x.start < y.start)) { h = x; i++; }
    else { h = y!; j++; }
    out.push(...b.slice(pos, h.start), ...h.lines);
    pos = h.end;
  }
  out.push(...b.slice(pos));
  return { ok: true, text: out.join("\n") };
}
