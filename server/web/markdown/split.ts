// 把一篇 Markdown 切成可以各自渲染的几段（流式输出时只有最后一段在变，前面的不用每帧重新解析）。
// 只在「切开和不切开渲染结果一定相同」的地方切，拿不准就不切：
// - 只在围栏代码块、$$ 公式块之外的空行处切；
// - 空行两边都得是顶格的普通段落或标题：列表、引用、表格、缩进内容（可能是上一项的延续）一律和前后连在一起；
// - 全文里有引用式链接定义（[名字]: 地址）或脚注时整篇不切——它们的定义可以写在任何位置。
// 这里只依赖字符串，网页和测试共用（test/markdown-split.test.ts 逐个对照切与不切的渲染结果）。

/// 这一行会不会和相邻的行连成同一个结构（列表、引用、表格、缩进代码、分隔线 / Setext 标题的下划线）
const STICKY = /^(?:\s|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|>|\||={3,}\s*$|-{3,}\s*$|\*{3,}\s*$|_{3,}\s*$|<)/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m;

const HTML_BLOCK_OPEN = /^ {0,3}<(svg|figure|details|div)\b[^>]*>/i;

export function splitBlocks(source: string): string[] {
  if (source.length < 400 || DEFINITION.test(source) || source.includes("[^")) return [source];
  const lines = source.split("\n");
  const out: string[] = [];
  let start = 0;
  let paraStart = 0;                 // 当前连续非空段落的起始行（避免更早的列表/引用永久阻止后续段落切块）
  let fence: string | null = null;   // 正在围栏代码块里：记下开头的围栏
  let math = false;                  // 正在 $$ 公式块里
  let htmlComment = false;           // 正在 <!-- 多行注释 --> 里
  let htmlTag: string | null = null; // 正在 <svg>/<figure>/<details>/<div> 块里
  let htmlDepth = 0;
  let lastText = "";                 // 当前这段里最后一个非空行
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const m = FENCE.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) fence = null;
      lastText = "```";   // 代码块结束后的空行可以切（下一行还要过顶格检查）
      continue;
    }
    if (math) {
      if (line.trim().endsWith("$$")) math = false;
      lastText = "$$";
      continue;
    }
    if (htmlComment) {
      if (line.includes("-->")) htmlComment = false;
      lastText = line.trim() || lastText;
      continue;
    }
    if (htmlTag) {
      const openRe = new RegExp(`<${htmlTag}\\b[^>]*>`, "gi");
      const closeRe = new RegExp(`</${htmlTag}\\s*>`, "gi");
      htmlDepth += (line.match(openRe) ?? []).length - (line.match(closeRe) ?? []).length;
      if (htmlDepth <= 0) { htmlTag = null; htmlDepth = 0; }
      lastText = line.trim() || lastText;
      continue;
    }
    const open = FENCE.exec(line);
    if (open) { fence = open[1]; lastText = line; continue; }
    if (line.trim().startsWith("$$") && !(line.trim().length > 2 && line.trim().endsWith("$$"))) { math = true; lastText = line; continue; }
    if (/^ {0,3}<!--/.test(line) && !line.includes("-->")) { htmlComment = true; lastText = line; continue; }
    const ho = HTML_BLOCK_OPEN.exec(line);
    if (ho) {
      const tag = ho[1].toLowerCase();
      const openRe = new RegExp(`<${tag}\\b[^>]*>`, "gi");
      const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
      const delta = (line.match(openRe) ?? []).length - (line.match(closeRe) ?? []).length;
      if (delta > 0) { htmlTag = tag; htmlDepth = delta; lastText = line; continue; }
    }
    if (line.trim() !== "") { lastText = line; continue; }
    // 空行：看能不能在这里切
    let next = i + 1;
    while (next < lines.length && lines[next].trim() === "") next++;
    if (next >= lines.length) break;
    const after = lines[next];
    const closed = lastText === "```" || lastText === "$$";
    if (!lastText || STICKY.test(after) || (!closed && STICKY.test(lastText))) {
      paraStart = next;
      continue;
    }
    // 当前这一小段（上一个空行之后）本身不能是列表、引用之类；更早已经结束的列表/引用不影响后续普通段落切块
    if (!closed && lines.slice(paraStart, i).some((l) => l.trim() !== "" && STICKY.test(l) && !/^#{1,6}\s/.test(l))) {
      paraStart = next;
      continue;
    }
    out.push(lines.slice(start, i).join("\n"));
    start = next;
    paraStart = next;
    lastText = "";
  }
  out.push(lines.slice(start).join("\n"));
  return out;
}

export interface IncrementalSplitState {
  raw: string;
  blocks: string[];
  stableCount: number;
  stableOffset: number;
  hasMath: boolean;
}

/// 在原文 raw 中定位末尾块 lastBlock 的起点（兼容 preprocessMath 改写行内公式/货币符号，且不跨越 \r\n）
function findTailOffset(raw: string, lastBlock: string, minOffset: number, preprocess: (s: string) => string): number {
  const direct = raw.lastIndexOf(lastBlock);
  if (direct > minOffset && raw.slice(direct) === lastBlock && raw.slice(direct - 2, direct) === "\n\n") return direct;
  if (raw.includes("\r")) return -1;
  // 按末尾块的行数从 raw 末尾反推边界，验证预处理后完全一致
  let breaksNeeded = 0;
  for (let i = 0; i < lastBlock.length; i++) if (lastBlock.charCodeAt(i) === 10) breaksNeeded++;
  let pos = raw.length;
  for (let b = 0; b <= breaksNeeded; b++) {
    const nl = raw.lastIndexOf("\n", pos - 1);
    if (nl < 0) return -1;
    pos = nl;
  }
  const idx = pos + 1;
  if (idx > minOffset && idx >= 2 && raw.slice(idx - 2, idx) === "\n\n" && preprocess(raw.slice(idx)) === lastBlock) {
    return idx;
  }
  return -1;
}

/// 流式追加时的增量切块：已封闭且后面隔着空行的前缀块不再重复 preprocessMath / splitBlocks。
/// 一旦新增尾部出现引用式链接定义或脚注，立即回退到全文重切，保证结果与全量一致。
export function splitBlocksIncremental(
  prev: IncrementalSplitState | null,
  raw: string,
  preprocess: (s: string) => string,
): IncrementalSplitState {
  if (
    prev &&
    prev.stableCount > 0 &&
    raw.startsWith(prev.raw) &&
    raw.length > prev.raw.length
  ) {
    const tailRaw = raw.slice(prev.stableOffset);
    if (!DEFINITION.test(tailRaw) && !tailRaw.includes("[^")) {
      const tailSource = preprocess(tailRaw);
      const tailBlocks = tailSource.length < 400 ? [tailSource] : splitBlocks(tailSource);
      // 只有尾部自身已经切出至少 2 块时才推进稳定边界（保留最后 1 块继续流式追加）
      let stableCount = prev.stableCount;
      let stableOffset = prev.stableOffset;
      const blocks = prev.blocks.slice(0, prev.stableCount).concat(tailBlocks);
      if (tailBlocks.length > 1) {
        const lastBlock = tailBlocks[tailBlocks.length - 1];
        const idx = findTailOffset(raw, lastBlock, prev.stableOffset, preprocess);
        if (idx > prev.stableOffset) {
          stableCount = blocks.length - 1;
          stableOffset = idx;
        }
      }
      return {
        raw,
        blocks,
        stableCount,
        stableOffset,
        hasMath: prev.hasMath || tailSource.includes("$"),
      };
    }
  }
  const source = preprocess(raw);
  const blocks = splitBlocks(source);
  let stableCount = 0;
  let stableOffset = 0;
  if (blocks.length > 1 && !DEFINITION.test(raw) && !raw.includes("[^")) {
    const lastBlock = blocks[blocks.length - 1];
    const idx = findTailOffset(raw, lastBlock, 1, preprocess);
    if (idx > 1) {
      stableCount = blocks.length - 1;
      stableOffset = idx;
    }
  }
  return { raw, blocks, stableCount, stableOffset, hasMath: source.includes("$") };
}

