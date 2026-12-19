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
  // rt 的结尾可以多出来：取距离最小的位置（同分取靠后的边界，前面多认的字不应使定稿末字又闪现一次）
  let best = 0;
  for (let j = 1; j <= m; j++) {
    if (prev[j] <= prev[best]) best = j;
  }
  return best === 0 ? 0 : r.ends[best - 1];
}

/// 灰字：rt 里还没定稿的部分（去掉开头的标点、空格）
export function liveTail(fin: string, rt: string): string {
  return rt.slice(alignedEnd(fin, rt)).replace(/^[\s\p{P}]+/u, "");
}

/// 两边都很长时把对齐过的前面去掉，免得每次从头算：留下 fin 的最后 keep 个字和 rt 里对应的部分
export function trimAligned(fin: string, rt: string, keep = 80): { fin: string; rt: string } {
  const { chars, ends } = letters(fin);
  // 落后时不能裁掉实时接口还没返回的那段正文，否则迟到的字会再次显示。
  if (chars.length <= keep * 2 || letters(rt).chars.length < chars.length - keep) return { fin, rt };
  const cut = ends[chars.length - keep - 1];
  const head = fin.slice(0, cut);
  return { fin: fin.slice(cut), rt: rt.slice(alignedEnd(head, rt)) };
}

/// 实时接口追赶轮询预览时可能多出标点。不能让标点挤掉已经看见的字。
export function previewBehind(current: string, next: string): boolean {
  if (!current || next.startsWith(current)) return false;
  if (next.length < current.length) return true;
  return letters(next).chars.length < letters(current).chars.length;
}

/// 流式识别停滞时，整段回显可能已经纠正了错字。恢复后若两路末尾有唯一的
/// 连续匹配，就从那里续写，避免旧的流式前缀又把错字换回来。
export function resumePreview(confirmed: string, stream: string): string {
  if (!confirmed || stream.startsWith(confirmed)) return stream;
  const a = letters(confirmed), b = letters(stream);
  const size = 8;
  if (a.chars.length < size) return stream;
  if (b.chars.length <= a.chars.length) return confirmed;
  const anchor = a.chars.slice(-size);
  let end = -1;
  for (let i = size; i <= b.chars.length; i++) {
    if (!anchor.every((ch, j) => ch === b.chars[i - size + j])) continue;
    if (end !== -1) return stream;
    end = i;
  }
  if (end < 0 || Math.abs(end - a.chars.length) > 4) return stream;
  return confirmed.slice(0, a.ends.at(-1)) + stream.slice(b.ends[end - 1]);
}

/// 正文在静音点提前切段，实时接口可能已读到切点之后。仅在末尾有唯一、
/// 连续的锚点时保留多读的几个字，不把整句识别差异带进下一段。
export function cutPreview(body: string, spoken: string): string {
  const a = letters(body).chars;
  const b = letters(spoken);
  const n = 6;
  if (a.length < n || b.chars.length <= n) return "";
  // 灰字可能用「4岁」，正文用「四岁」。只折叠一对一的数字，保留原文索引。
  const digit = (ch: string) => {
    const index = "零一二三四五六七八九".indexOf(ch);
    return index < 0 ? ch : String(index);
  };
  const anchor = a.slice(-n).map(digit);
  let end = -1;
  for (let i = n; i <= b.chars.length; i++) {
    if (!anchor.every((ch, j) => ch === digit(b.chars[i - n + j]))) continue;
    if (end >= 0) return "";
    end = i;
  }
  if (end < 0 || end === b.chars.length) return "";
  // 切点最多提前两秒，密集数字和英文可能超过 16 个字符。长尾需额外核对前六字。
  const remaining = b.chars.length - end;
  if (remaining > 16) {
    if (remaining > 24 || end < 2 * n || a.length < 2 * n) return "";
    if (!a.slice(-2 * n, -n).every((ch, j) => digit(ch) === digit(b.chars[end - 2 * n + j]))) return "";
    // 连续数字或英文单词按一组计，纯中文仍限制在 16 字内。
    if (b.chars.slice(end).join("").replace(/[a-z0-9]+/g, "x").length > 16) return "";
  }
  return spoken.slice(b.ends[end - 1]).replace(/^[\s\p{P}]+/u, "");
}

/// 下一句可能从同一处重说，也可能直接接在多读的字后面。
export function joinPreview(carry: string, next: string): string {
  if (!carry || !next) return carry || next;
  const a = letters(carry).chars, b = letters(next);
  if (b.chars.length && b.chars.every((c, i) => c === a[i])) return carry;
  for (let n = Math.min(a.length, b.chars.length); n >= 2; n--) {
    if (a.slice(-n).every((ch, i) => ch === b.chars[i])) {
      if (n === a.length) return next;
      return carry.replace(/[。.!?！？]+$/u, "") + next.slice(b.ends[n - 1]);
    }
  }
  return carry + next;
}

/// 只补传尾部时，重叠音频可能从半个词开始。只在两侧都能唯一定位的末尾
/// 接上新文字。最多允许改写旧预览末尾两个字，不能把无关片段直接拼到一起。
export function extendPreview(current: string, window: string): string | undefined {
  const a = letters(current), b = letters(window);
  const size = 6;
  for (let back = 0; back <= 2; back++) {
    const end = a.chars.length - back;
    if (end < size) break;
    const anchor = a.chars.slice(end - size, end);
    const unique = (chars: string[]) => {
      let match = -1;
      for (let i = size; i <= chars.length; i++) {
        if (!anchor.every((ch, j) => ch === chars[i - size + j])) continue;
        if (match !== -1) return -1;
        match = i;
      }
      return match;
    };
    const at = unique(b.chars);
    if (at < 0 || at + back >= b.chars.length || unique(a.chars) !== end) continue;
    return current.slice(0, a.ends[end - 1]) + window.slice(b.ends[at - 1]);
  }
}
