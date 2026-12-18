/// 两段文字接在一起时，英文单词之间留空格；中文、日文之间不加。
export function joiner(before: string, text: string): string {
  return /[A-Za-z0-9.,!?;:"')”’]$/.test(before) && /^["'(“‘]?[A-Za-z0-9]/.test(text) ? " " : "";
}

/// 实时接口按句给的文字拼成一段：英文句子之间留空格（「cards. After」），中文直接相连。
export function joinSentences(parts: readonly string[]): string {
  let out = "";
  // 静音句可能没有 partial，按句号索引的数组会留空位。
  for (const p of parts) if (p) out += joiner(out, p) + p;
  return out;
}

/// 整理偶尔吞掉话题切换处的内容。长稿中即使别处补了字也检查局部遗漏。
/// 允许标点、大小写、重复句和明确改口，不让数字格式转换触发短缺口保护。
export function checkedRevision(input: string, output: string, carried = ""): string {
  let text = output.trim();
  if (!text) return input;
  const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  // 上一批末句没有写进 prefix。模型偶尔把它当成只供参考的上下文，
  // 直接从新段开始输出。仅在新段开头能精确定位且末句确实消失时补回。
  if (carried && input.startsWith(carried)) {
    const last = normalize(carried);
    const start = normalize(input.slice(carried.length)).slice(0, 8);
    const result = normalize(text);
    if (last.length >= 4 && start.length === 8 && result.startsWith(start) &&
        !result.includes(last) && !/^(不对|改成|我是说|应该是|更正|sorry|imean)/u.test(start)) {
      text = carried + joiner(carried, text) + text;
    }
  }
  const before = normalize(input), after = normalize(text);
  const shorter = before.length - after.length;
  if (shorter < 4 || (shorter < 18 && before.length < 80)) return text;
  const kept = new Set<string>();
  for (let i = 0; i + 3 <= after.length; i++) kept.add(after.slice(i, i + 3));
  let missing = 0;
  for (let i = 0; i + 3 <= before.length; i++) {
    if (!kept.has(before.slice(i, i + 3))) {
      if (++missing >= 18) return input;
      continue;
    }
    // 去掉缺口两端跨界的三字片段。仅当整理稿中前后各四个字直接相接时，
    // 才把局部差异判作删除，避免把人名纠错、数字格式变化当成漏字。
    const start = i - missing + 2;
    if (missing >= 6 && start >= 4 && i + 4 <= before.length &&
        after.includes(before.slice(start - 4, start) + before.slice(i, i + 4)) &&
        !/不对|改成|我是说|应该是|就是说|那个/u.test(before.slice(start, i))) return input;
    missing = 0;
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
  private inFlight = "";
  private failed = false;
  private failures = 0;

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
    if (this.segments >= 3 || this.pending.length >= 100) this.prepare();
  }

  prepare() {
    if (this.busy || this.failed || !this.pending) return;
    const input = this.input();
    this.inFlight = input;
    this.pending = "";
    this.segments = 0;
    this.busy = this.tidy(input).then((result) => {
      this.accept(checkedRevision(input, result, this.tail));
    }).catch(() => {
      // 连续失败时不能把整场听写越攒越长、每次重发。保留这一批原稿，
      // 只带最后一句给后续批次，等服务恢复后仍能整理新段。
      if (++this.failures >= 2) {
        this.accept(input);
        return;
      }
      this.failed = true;
      this.segments++;
      this.pending = input + joiner(input, this.pending) + this.pending;
      this.tail = "";
    }).finally(() => { this.inFlight = ""; this.busy = undefined; });
  }

  private accept(text: string) {
    this.failures = 0;
    const [prefix, tail] = splitLastSentence(text);
    this.prefix += prefix;
    this.tail = tail;
  }

  private input() {
    return this.tail + joiner(this.tail, this.pending) + this.pending;
  }

  // 长听写限制停止后的等待。未完成的批次保留原文，已整理的前缀不回退。
  snapshot() {
    const tail = this.inFlight || this.tail;
    return this.prefix + tail + joiner(tail, this.pending) + this.pending;
  }

  async finish(budgetMs?: number) {
    let expired = false;
    const complete = async () => {
      await this.busy;
      if (expired || !this.pending) return this.snapshot();
      const input = this.input();
      return this.prefix + checkedRevision(input, await this.tidy(input), this.tail);
    };
    if (budgetMs === undefined) return complete();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<string>(resolve => {
      timer = setTimeout(() => {
        expired = true;
        resolve(this.snapshot());
      }, budgetMs);
    });
    try {
      return await Promise.race([complete(), deadline]);
    } finally {
      clearTimeout(timer!);
    }
  }
}
