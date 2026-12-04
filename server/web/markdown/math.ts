// 公式预处理（与 iOS 端规则一致）：
// - \[…\] 换成独立的 $$…$$ 块，\(…\) 换成 $…$
// - $…$ 只在"像公式"时保留：开头 $ 后面不是空白，结尾 $ 前面不是空白，结尾 $ 后面不是数字（Pandoc 的规则），
//   这样「$5 和 $10」不会被当成公式；其余的 $ 一律转义成 \$
// - 代码块和行内代码里的内容不动

export function preprocessMath(src: string): string {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fence: string | null = null;
  let inMathBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();

    if (fence) {
      out.push(line);
      if (t.startsWith(fence) && t.slice(fence.length).trim() === "") fence = null;
      continue;
    }
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (f) { fence = f[1]; out.push(line); continue; }

    if (inMathBlock) {
      if (t === "$$" || t === "\\]") { out.push("$$"); inMathBlock = false; } else out.push(line);
      continue;
    }
    // 独立公式块的开始：单独一行的 $$ 或 \[
    if (t === "$$" || t === "\\[") { out.push("$$"); inMathBlock = true; continue; }
    // 一行里的 \[ … \] 或 $$ … $$
    const one = /^\s*(?:\\\[(.+)\\\]|\$\$(.+)\$\$)\s*$/.exec(line);
    if (one) { out.push("$$", (one[1] ?? one[2]).trim(), "$$"); continue; }

    out.push(inlineLine(line));
  }
  if (inMathBlock) out.push("$$");
  return out.join("\n");
}

/// 处理一行里的行内公式，跳过 `行内代码`
function inlineLine(line: string): string {
  let res = "";
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === "`") {
      const m = /^`+/.exec(line.slice(i))![0];
      const end = line.indexOf(m, i + m.length);
      if (end >= 0) { res += line.slice(i, end + m.length); i = end + m.length; continue; }
      res += m; i += m.length; continue;
    }
    if (c === "\\" && line[i + 1] === "(") {
      const end = line.indexOf("\\)", i + 2);
      if (end > i + 2) { res += "$" + line.slice(i + 2, end).trim() + "$"; i = end + 2; continue; }
    }
    if (c === "\\" && i + 1 < line.length) { res += line.slice(i, i + 2); i += 2; continue; }
    if (c === "$") {
      // $$…$$ 写在行内：当作行内公式
      const dbl = line[i + 1] === "$";
      const open = dbl ? "$$" : "$";
      const start = i + open.length;
      const end = findClose(line, start, open);
      if (end > 0) { res += "$" + line.slice(start, end).trim() + "$"; i = end + open.length; continue; }
      res += "\\$"; i += 1; continue;
    }
    res += c; i += 1;
  }
  return res;
}

function findClose(line: string, start: number, open: string): number {
  if (start >= line.length || /\s/.test(line[start])) return -1;
  for (let j = start + 1; j < line.length; j++) {
    if (line[j] === "\\") { j++; continue; }
    if (line.startsWith(open, j)) {
      if (/\s/.test(line[j - 1])) continue;
      if (/\d/.test(line[j + open.length] ?? "")) continue;
      return j;
    }
  }
  return -1;
}
