import { type MDRun, parse, runs as mdRuns } from "./markdown";

/// Markdown → HTML（PDF 和 HTML 导出共用）
export function htmlPage(md: string, title: string): string {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>
body{font-family:-apple-system,"PingFang SC","Helvetica Neue",sans-serif;font-size:11pt;line-height:1.6;color:#222;max-width:760px;margin:0 auto;padding:8px}
h1{font-size:20pt;color:#1F3A5F;margin:0 0 12px}h2{font-size:15pt;color:#1F3A5F;margin:20px 0 8px}h3{font-size:12.5pt;margin:16px 0 6px}
p{margin:0 0 8px}ul,ol{margin:0 0 8px;padding-left:22px}li{margin:2px 0}
blockquote{margin:8px 0;padding:2px 12px;border-left:3px solid #C8CDD6;color:#555}
code{font-family:Menlo,monospace;font-size:9.5pt;background:#F2F2F2;padding:1px 3px;border-radius:3px}
pre{background:#F2F2F2;padding:10px;border-radius:6px;white-space:pre-wrap;font-size:9.5pt}pre code{background:none;padding:0}
table{border-collapse:collapse;width:100%;margin:8px 0;font-size:10pt}th,td{border:1px solid #BFBFBF;padding:4px 8px;text-align:left;vertical-align:top}th{background:#EDEFF3}
hr{border:none;border-top:1px solid #CCC;margin:16px 0}a{color:#0563C1}
tr{page-break-inside:avoid}h1,h2,h3{page-break-after:avoid}
</style></head><body>
${htmlBody(md)}
</body></html>`;
}

export function htmlBody(md: string): string {
  let html = "";
  const listStack: { ordered: boolean; listID: number }[] = [];

  const closeLists = (depth: number) => {
    while (listStack.length > depth) html += listStack.pop()!.ordered ? "</ol>" : "</ul>";
  };

  for (const b of parse(md)) {
    if (b.kind === "listItem") {
      if (listStack.length > 0 && listStack[0].listID !== b.listID) closeLists(0);
      closeLists(b.level + 1);
      while (listStack.length < b.level + 1) {
        listStack.push({ ordered: b.ordered, listID: b.listID });
        html += b.ordered ? "<ol>" : "<ul>";
      }
      html += `<li>${inline(b.runs)}</li>`;
      continue;
    }
    closeLists(0);
    switch (b.kind) {
      case "heading": html += `<h${b.level}>${inline(b.runs)}</h${b.level}>`; break;
      case "paragraph": html += `<p>${inline(b.runs)}</p>`; break;
      case "quote": html += `<blockquote>${inline(b.runs)}</blockquote>`; break;
      case "code": html += `<pre><code>${esc(b.text)}</code></pre>`; break;
      case "rule": html += "<hr>"; break;
      case "table":
        html += "<table>";
        b.rows.forEach((row, i) => {
          const tag = i === 0 ? "th" : "td";
          html += "<tr>" + row.map((c) => `<${tag}>${inline(mdRuns(c))}</${tag}>`).join("") + "</tr>";
        });
        html += "</table>";
        break;
    }
  }
  closeLists(0);
  return html;
}

export function safeExportHref(raw: string): string | null {
  const trimmed = raw.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
  if (!trimmed) return null;
  if (/^(#|\/(?!\/)|\.\/|\.\.\/)/.test(trimmed)) return trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    return /^(https?:|mailto:)$/i.test(u.protocol) ? trimmed : null;
  } catch {
    return null;
  }
}

export function inline(rs: MDRun[]): string {
  return rs.map((r) => {
    let s = esc(r.text).split("\n").join("<br>");
    if (r.code) s = `<code>${s}</code>`;
    if (r.italic) s = `<em>${s}</em>`;
    if (r.bold) s = `<strong>${s}</strong>`;
    if (r.link !== undefined) {
      const href = safeExportHref(r.link);
      if (href !== null) s = `<a href="${esc(href)}">${s}</a>`;
    }
    return s;
  }).join("");
}

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
