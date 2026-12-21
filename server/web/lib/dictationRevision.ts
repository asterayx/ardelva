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

const sentenceEnd = /(?:[。！？!?]+|\.(?=\s|["”’])|\n)[”’」』）"]*\s*/gu;

// 忽略标点、大小写和空白，但不能让 3.5、35、-35 和 35% 变成相同的内容。
function content(text: string): string {
  const s = text.normalize("NFKC").toLowerCase().replace(/([a-z0-9])\s+(?=[a-z0-9])/g, "$1_");
  return s.match(/\p{N}+(?:[.,:/]\p{N}+)*|[\p{L}\p{M}\p{Sc}_%+−-]/gu)?.join("") ?? "";
}

const quantity = /[\p{N}零〇一二三四五六七八九十百千万亿]/u;

// 只接受模型实际提出的去重、去填充词或明确改口。先对齐后缀，保留改口后的那一次。
function faithful(before: string, after: string): boolean {
  if (before === after) return true;
  if (!after || before.length <= after.length) return false;
  let end = after.length;
  const removed = before.length - after.length;
  while (end && before[end + removed - 1] === after[end - 1]) end--;
  if (before.slice(0, end) !== after.slice(0, end)) return false;
  const drop = before.slice(end, end + removed);
  if (/^(?:嗯+|呃+|uh_|um_)$/u.test(drop)) return true;
  if (removed <= 20 && /(?:不对|我是说|更正为|改成|i_mean_)$/u.test(drop) && end < after.length) return true;
  return removed > 1 && !quantity.test(drop) && after.startsWith(drop, end);
}

// 同一句里可能既有不该改写的内容，又有正确去掉的结巴。只采纳模型在
// 相同上下文中确认的去重，不能直接对原稿全局去重（人名、强调、数值等）。
function keepConfirmedDedup(raw: string, edit: string): string {
  return raw.replace(/([\p{Script=Han}]{1,6})\1/gu, (twice, word: string, at: number) => {
    if (quantity.test(word) || at === 0 || edit.includes(twice)) return twice;
    const next = at + twice.length;
    const context = raw[at - 1] + word + raw.slice(next, next + 4);
    return context.length >= 5 && edit.includes(context) && !raw.includes(context) ? word : twice;
  });
}

// 在两稿中都唯一的句首划分比较范围。模型可能重新断句，不能按句子序号硬配。
function sentenceStarts(text: string): Map<string, number> {
  const starts = new Map<string, number>();
  for (const m of text.matchAll(sentenceEnd)) {
    const pos = m.index + m[0].length;
    const key = content(text.slice(pos, pos + 24)).slice(0, 6);
    if (key.length === 6) starts.set(key, starts.has(key) ? -1 : pos);
  }
  return starts;
}

/// 长听写分批整理时，某句被改写只回退受影响的部分，保留其他句子的标点和分段。
export function faithfulRevision(input: string, revised: string): string {
  if (input === revised || faithful(content(input), content(revised))) return revised;
  const starts = sentenceStarts(revised);
  let from = 0, to = 0, out = "";
  function append(i: number, j: number) {
    const raw = input.slice(from, i), edit = revised.slice(to, j);
    out += faithful(content(raw), content(edit)) ? edit : keepConfirmedDedup(raw, edit);
    from = i;
    to = j;
  }
  for (const [key, i] of sentenceStarts(input)) {
    const j = starts.get(key);
    if (i > from && j !== undefined && j > to) append(i, j);
  }
  append(input.length, revised.length);
  return out;
}

/// 已整理的末句留给下一轮，允许「周二。不对，周四」这样的跨段改口。
/// 没有断句时不强切。分隔符和空白留在前缀里，拼回去时保留段落。
function splitLastSentence(text: string): [string, string] {
  let cut = 0;
  for (const m of text.matchAll(sentenceEnd)) {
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
  private batched = false;
  private fastestMs?: number;

  constructor(private tidy: (text: string) => Promise<string>) {}

  add(text: string) {
    if (!text) return;
    // 暂时的 502/503 不能让余下整场录音都等到停止才整理。
    this.failed = false;
    this.segments++;
    this.pending += joiner(this.pending, text) + text;
  }

  // 每次整理要重发上次的末句。短段攒三段，文字较多时提早发。
  prepareBatch() {
    this.batched = true;
    if (this.segments >= 3 || this.pending.length >= 100) this.prepare();
  }

  private check(input: string, result: string) {
    const text = checkedRevision(input, result, this.tail);
    return this.batched ? faithfulRevision(input, text) : text;
  }

  prepare() {
    if (this.busy || this.failed || !this.pending) return;
    const input = this.input();
    this.inFlight = input;
    this.pending = "";
    this.segments = 0;
    const sent = Date.now();
    this.busy = this.tidy(input).then((result) => {
      this.fastestMs = Math.min(this.fastestMs ?? Infinity, Date.now() - sent);
      this.accept(this.check(input, result));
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
    if (budgetMs !== undefined && budgetMs <= 0) return this.snapshot();
    const until = budgetMs === undefined ? Infinity : Date.now() + budgetMs;
    let expired = false;
    const complete = async () => {
      await this.busy;
      if (expired || !this.pending) return this.snapshot();
      // 末段通常较短，允许它比最快的已完成批次快一倍。剩余时间连这个
      // 估计都不够时，直接保留尾段，避免刚发出请求就放弃等待。
      const remaining = until - Date.now();
      if (remaining <= 0 || (this.fastestMs !== undefined && this.fastestMs > remaining * 2)) return this.snapshot();
      const input = this.input();
      return this.prefix + this.check(input, await this.tidy(input));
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
