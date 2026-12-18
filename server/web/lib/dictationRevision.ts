/// 两段文字接在一起时，英文单词之间留空格；中文、日文之间不加。
export function joiner(before: string, text: string): string {
  return /[A-Za-z0-9.,!?;:"')”’]$/.test(before) && /^["'(“‘]?[A-Za-z0-9]/.test(text) ? " " : "";
}

/// 实时接口按句给的文字拼成一段：英文句子之间留空格（「cards. After」），中文直接相连。
export function joinSentences(parts: readonly string[]): string {
  let out = "";
  for (const p of parts) out += joiner(out, p) + p;
  return out;
}

/// 整理偶尔会把话题切换处的一整段当成废话删掉。只在稿子明显缩短且连续
/// 20 个字里连一个三字片段都没留下时，保留这一批原稿。标点、大小写、重复句不影响判断。
export function checkedRevision(input: string, output: string): string {
  const text = output.trim();
  if (!text) return input;
  const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const before = normalize(input), after = normalize(text);
  if (before.length - after.length < 18) return text;
  const kept = new Set<string>();
  for (let i = 0; i + 3 <= after.length; i++) kept.add(after.slice(i, i + 3));
  let missing = 0;
  for (let i = 0; i + 3 <= before.length; i++) {
    if (kept.has(before.slice(i, i + 3))) missing = 0;
    else if (++missing >= 18) return input;
  }
  return text;
}

/// 已整理的末句留给下一轮，允许「周二。不对，周四」这样的跨段改口。
/// 没有断句时不强切。分隔符和空白留在前缀里，拼回去时保留段落。
function splitLastSentence(text: string): [string, string] {
  let cut = 0;
  for (const m of text.matchAll(/(?:[。！？!?]+|\.(?=\s|["”’])|\n)[”’」』）"]*\s*/gu)) {
    const end = m.index + m[0].length;
    if (end < text.length) cut = end;
  }
  return [text.slice(0, cut), text.slice(cut)];
}

/// 单次听写私有。后台最多一个请求，落后时合并积压的文字，失败保留原稿，下一段到达或停止时重试。
export class DictationRevision {
  private prefix = "";
  private tail = "";
  private pending = "";
  private segments = 0;
  private busy?: Promise<void>;
  private failed = false;

  constructor(private tidy: (text: string) => Promise<string>) {}

  add(text: string) {
    if (!text) return;
    // 暂时的 502/503 不能让余下整场录音都等到停止才整理。
    this.failed = false;
    this.segments++;
    this.pending += joiner(this.pending, text) + text;
  }

  // 每次整理要重发上次的末句。短段攒三段，文字较多时提早发，停止时直接清空积压。
  prepareBatch() {
    if (this.segments >= 3 || this.pending.length >= 180) this.prepare();
  }

  prepare() {
    if (this.busy || this.failed || !this.pending) return;
    const input = this.input();
    this.pending = "";
    this.segments = 0;
    this.busy = this.tidy(input).then((result) => {
      const [prefix, tail] = splitLastSentence(checkedRevision(input, result));
      this.prefix += prefix;
      this.tail = tail;
    }).catch(() => {
      this.failed = true;
      this.segments++;
      this.pending = input + joiner(input, this.pending) + this.pending;
      this.tail = "";
    }).finally(() => { this.busy = undefined; });
  }

  private input() {
    return this.tail + joiner(this.tail, this.pending) + this.pending;
  }

  async finish() {
    await this.busy;
    if (!this.pending) return this.prefix + this.tail;
    const input = this.input();
    return this.prefix + checkedRevision(input, await this.tidy(input));
  }
}
