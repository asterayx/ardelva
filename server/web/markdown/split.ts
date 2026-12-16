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

export function splitBlocks(source: string): string[] {
  if (source.length < 400 || DEFINITION.test(source) || source.includes("[^")) return [source];
  const lines = source.split("\n");
  const out: string[] = [];
  let start = 0;
  let fence: string | null = null;   // 正在围栏代码块里：记下开头的围栏
  let math = false;                  // 正在 $$ 公式块里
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
    const open = FENCE.exec(line);
    if (open) { fence = open[1]; lastText = line; continue; }
    if (line.trim().startsWith("$$") && !(line.trim().length > 2 && line.trim().endsWith("$$"))) { math = true; lastText = line; continue; }
    if (line.trim() !== "") { lastText = line; continue; }
    // 空行：看能不能在这里切
    let next = i + 1;
    while (next < lines.length && lines[next].trim() === "") next++;
    if (next >= lines.length) break;
    const after = lines[next];
    const closed = lastText === "```" || lastText === "$$";
    if (!lastText || STICKY.test(after) || (!closed && STICKY.test(lastText))) continue;
    // 这一段的开头也不能是列表、引用之类（段落可以「懒延续」在它们后面，属于同一个结构）
    if (!closed && lines.slice(start, i).some((l) => l.trim() !== "" && STICKY.test(l) && !/^#{1,6}\s/.test(l))) continue;
    out.push(lines.slice(start, i).join("\n"));
    start = next;
    lastText = "";
  }
  out.push(lines.slice(start).join("\n"));
  return out;
}
