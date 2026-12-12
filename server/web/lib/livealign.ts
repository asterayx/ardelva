// 听写的灰字：实时接口的文字（rt）里，哪些已经由整段识别定稿（fin）。
// 两路识别同一段声音，用字不完全一样（标点、同音字、数字写法），所以按编辑距离对齐：
// 两边都从头开始，fin 要全部用完，rt 的结尾可以多出来；rt 里对上 fin 结尾的位置之后就是还没定稿的灰字。
// 只比字母、数字和汉字（标点、空格、大小写不算）。实时接口落后时（rt 还没说到 fin 的结尾）没有灰字。

const WORD = /[\p{L}\p{N}]/u;

/// 文字里参与比较的字，和每个字在原文里结束的位置
function letters(s: string): { chars: string[]; ends: number[] } {
  const chars: string[] = [];
  const ends: number[] = [];
  let i = 0;
  for (const ch of s) {
    i += ch.length;
    if (WORD.test(ch)) { chars.push(ch.toLowerCase()); ends.push(i); }
  }
  return { chars, ends };
}

/// rt 原文里对上 fin 结尾的位置（之后是灰字）
export function alignedEnd(fin: string, rt: string): number {
  const f = letters(fin).chars;
  const r = letters(rt);
  const m = r.chars.length;
  if (!f.length || !m) return 0;
  // 编辑距离，按行滚动；prev[j]：fin 的前 i 个字对 rt 的前 j 个字
  let prev = new Int32Array(m + 1);
  let cur = new Int32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= f.length; i++) {
    cur[0] = i;
    const c = f[i - 1];
    for (let j = 1; j <= m; j++) {
      cur[j] = Math.min(prev[j - 1] + (r.chars[j - 1] === c ? 0 : 1), prev[j] + 1, cur[j - 1] + 1);
    }
    [prev, cur] = [cur, prev];
  }
  // rt 的结尾可以多出来：取距离最小的位置（一样小取靠前的，多出来的字留给灰字）
  let best = 0;
  for (let j = 1; j <= m; j++) if (prev[j] < prev[best]) best = j;
  return best === 0 ? 0 : r.ends[best - 1];
}

/// 灰字：rt 里还没定稿的部分（去掉开头的标点、空格）
export function liveTail(fin: string, rt: string): string {
  return rt.slice(alignedEnd(fin, rt)).replace(/^[\s\p{P}]+/u, "");
}

/// 两边都很长时把对齐过的前面去掉，免得每次从头算：留下 fin 的最后 keep 个字和 rt 里对应的部分
export function trimAligned(fin: string, rt: string, keep = 80): { fin: string; rt: string } {
  const { chars, ends } = letters(fin);
  if (chars.length <= keep * 2) return { fin, rt };
  const cut = ends[chars.length - keep - 1];
  const head = fin.slice(0, cut);
  return { fin: fin.slice(cut), rt: rt.slice(alignedEnd(head, rt)) };
}
