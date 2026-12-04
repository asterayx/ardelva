// 在浏览器里把 docx / xlsx / pptx 转成 Markdown 文字（与 iOS OfficeExtractor 的输出风格接近）。
// Office 文件是 ZIP 包：读中央目录，用 DecompressionStream("deflate-raw") 解压需要的 XML。

interface Entry { name: string; method: number; compSize: number; offset: number }

async function readZip(buf: ArrayBuffer): Promise<Map<string, Entry> & { read(name: string): Promise<string | null> }> {
  const v = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是有效的 Office 文件");
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const map = new Map<string, Entry>() as Map<string, Entry> & { read(name: string): Promise<string | null> };
  for (let i = 0; i < count && v.getUint32(p, true) === 0x02014b50; i++) {
    const method = v.getUint16(p + 10, true);
    const compSize = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true), extraLen = v.getUint16(p + 30, true), commentLen = v.getUint16(p + 32, true);
    const offset = v.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
    map.set(name, { name, method, compSize, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  map.read = async (name) => {
    const e = map.get(name);
    if (!e) return null;
    const lp = e.offset;
    const start = lp + 30 + v.getUint16(lp + 26, true) + v.getUint16(lp + 28, true);
    const data = new Uint8Array(buf, start, e.compSize);
    if (e.method === 0) return dec.decode(data);
    if (e.method !== 8) return null;
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return await new Response(stream).text();
  };
  return map;
}

const parseXML = (s: string) => new DOMParser().parseFromString(s, "application/xml");
const byTag = (n: Document | Element, local: string) => Array.from(n.getElementsByTagNameNS("*", local));
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export async function officeToMarkdown(file: File): Promise<string> {
  const ext = file.name.split(".").pop()?.toLowerCase();
  const zip = await readZip(await file.arrayBuffer());
  if (ext === "docx") return docx(zip);
  if (ext === "xlsx") return xlsx(zip);
  if (ext === "pptx") return pptx(zip);
  throw new Error("只支持 docx、xlsx、pptx");
}

async function docx(zip: Awaited<ReturnType<typeof readZip>>): Promise<string> {
  const xml = await zip.read("word/document.xml");
  if (!xml) throw new Error("文档内容为空");
  const doc = parseXML(xml);
  const out: string[] = [];
  const body = byTag(doc, "body")[0];
  if (!body) return "";
  for (const el of Array.from(body.children)) {
    if (el.localName === "p") {
      const t = byTag(el, "t").map((x) => x.textContent ?? "").join("");
      if (!t.trim()) continue;
      const style = byTag(el, "pStyle")[0]?.getAttribute("w:val") ?? "";
      const h = /heading\s*(\d)|^(\d)$|标题\s*(\d)/i.exec(style);
      const level = h ? Number(h[1] ?? h[2] ?? h[3]) : 0;
      const isList = byTag(el, "numPr").length > 0;
      out.push(level ? `${"#".repeat(Math.min(level, 6))} ${t}` : isList ? `- ${t}` : t);
    } else if (el.localName === "tbl") {
      const rows = byTag(el, "tr").map((tr) => byTag(tr, "tc").map((tc) =>
        byTag(tc, "p").map((p) => byTag(p, "t").map((x) => x.textContent ?? "").join("")).join(" ")));
      if (!rows.length) continue;
      const n = Math.max(...rows.map((r) => r.length));
      const fix = (r: string[]) => `| ${Array.from({ length: n }, (_, i) => cell(r[i] ?? "")).join(" | ")} |`;
      out.push([fix(rows[0]), `|${" --- |".repeat(n)}`, ...rows.slice(1).map(fix)].join("\n"));
    }
  }
  return out.join("\n\n");
}

async function xlsx(zip: Awaited<ReturnType<typeof readZip>>): Promise<string> {
  const shared: string[] = [];
  const ss = await zip.read("xl/sharedStrings.xml");
  if (ss) for (const si of byTag(parseXML(ss), "si")) shared.push(byTag(si, "t").map((t) => t.textContent ?? "").join(""));
  const wb = parseXML((await zip.read("xl/workbook.xml")) ?? "<x/>");
  const rels = parseXML((await zip.read("xl/_rels/workbook.xml.rels")) ?? "<x/>");
  const target = new Map(byTag(rels, "Relationship").map((r) => [r.getAttribute("Id"), r.getAttribute("Target") ?? ""]));
  const out: string[] = [];
  for (const sh of byTag(wb, "sheet")) {
    const rid = sh.getAttribute("r:id") ?? sh.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
    let path = target.get(rid) ?? "";
    path = path.startsWith("/") ? path.slice(1) : `xl/${path.replace(/^\.\//, "")}`;
    const xml = await zip.read(path);
    if (!xml) continue;
    const rows: string[][] = [];
    for (const row of byTag(parseXML(xml), "row").slice(0, 500)) {
      const r: string[] = [];
      for (const c of byTag(row, "c")) {
        const ref = c.getAttribute("r") ?? "";
        const col = colIndex(ref.replace(/\d+/g, ""));
        const t = c.getAttribute("t");
        const v = byTag(c, "v")[0]?.textContent ?? byTag(c, "t").map((x) => x.textContent ?? "").join("");
        r[col >= 0 ? col : r.length] = t === "s" ? shared[Number(v)] ?? "" : v;
      }
      if (r.some((x) => x)) rows.push(Array.from(r, (x) => x ?? ""));
    }
    out.push(`## ${sh.getAttribute("name") ?? "工作表"}`);
    if (!rows.length) { out.push("（空）"); continue; }
    const n = Math.min(30, Math.max(...rows.map((r) => r.length)));
    const fix = (r: string[]) => `| ${Array.from({ length: n }, (_, i) => cell(r[i] ?? "")).join(" | ")} |`;
    out.push([fix(rows[0]), `|${" --- |".repeat(n)}`, ...rows.slice(1).map(fix)].join("\n"));
  }
  return out.join("\n\n");
}

function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

async function pptx(zip: Awaited<ReturnType<typeof readZip>>): Promise<string> {
  const slides = [...zip.keys()].filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => Number(/\d+/.exec(a.slice(11))![0]) - Number(/\d+/.exec(b.slice(11))![0]));
  const out: string[] = [];
  for (const [i, s] of slides.entries()) {
    const doc = parseXML((await zip.read(s)) ?? "<x/>");
    const paras = byTag(doc, "p").map((p) => byTag(p, "t").map((t) => t.textContent ?? "").join("")).filter((t) => t.trim());
    out.push(`## 第 ${i + 1} 页${paras[0] ? `：${paras[0]}` : ""}`);
    out.push(paras.slice(1).map((p) => `- ${p}`).join("\n"));
  }
  return out.join("\n\n");
}
