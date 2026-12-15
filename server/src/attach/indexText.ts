import { decodeText, extOf, pdfText } from "./index";
import { officeToMarkdown } from "./office";
import { parseDocument, type DocumentData } from "./document";
import { uploadKey } from "./keys";

// Keep source locations alongside indexed text. Sparse sheets must not be
// expanded into rectangular Markdown, which can be orders of magnitude larger.
export function indexText(doc: DocumentData): string {
  if (doc.kind === "xlsx") {
    const lines: string[] = [];
    for (const sheet of doc.sheets) {
      lines.push("## 工作表：" + sheet.name);
      sheet.rows.forEach((row, i) => {
        const cells = row.filter(Boolean);
        if (cells.length) lines.push(`${sheet.name} 第 ${sheet.numbers[i]} 行 | ${cells.join(" | ")}`);
      });
    }
    return lines.join("\n");
  }
  return doc.parts.join("\n\n");
}

// Resolve the original only within this user's upload directory. The derived
// preview key also works for the existing /memory/documents API.
export async function uploadIndexText(userId: string, textKey: string,
  read: (key: string) => Promise<Uint8Array | null>): Promise<string | null> {
  const text = async (key: string) => {
    const bytes = await read(key);
    return bytes && new TextDecoder().decode(bytes);
  };
  if (!uploadKey(textKey, userId) || !/\.(txt|md)$/.test(textKey)) return text(textKey);
  const key = textKey.slice(0, textKey.lastIndexOf("."));
  if (!uploadKey(key, userId)) return text(textKey);
  const name = key.slice(key.lastIndexOf("/") + 1);
  const office = textKey.endsWith(".md");
  const cachedText = async () => {
    const cached = await text(key + "/document-v1.json");
    const doc = cached && parseDocument(cached);
    return doc ? indexText(doc) : null;
  };
  const pdfName = extOf(name) === "pdf";
  if (office || pdfName) {
    const cached = await cachedText();
    if (cached !== null) return cached;
  }
  const data = await read(key);
  if (!data) return text(textKey);
  if (office) {
    let doc: DocumentData | undefined;
    await officeToMarkdown(data, extOf(name), { capture: d => { doc = d; } });
    return doc ? indexText(doc) : text(textKey);
  }
  // MIME-only PDF uploads may have no extension.
  if (pdfName || new TextDecoder().decode(data.subarray(0,5)) === "%PDF-") {
    if (!pdfName) {
      const cached = await cachedText();
      if (cached !== null) return cached;
    }
    const pdf = await pdfText(data, { sandbox: () => null, newId: () => crypto.randomUUID() });
    // Pre-cache uploads may already have OCR in the derived preview.
    // Restore only the matching scanned pages of this same upload.
    if (pdf.document.pending.length) {
      const preview = await text(textKey);
      for (const page of preview?.split(/\n\n(?=--- 第 \d+ 页)/) ?? []) {
        const n = Number(/^--- 第 (\d+) 页（扫描页，OCR 识别）---/.exec(page)?.[1]);
        if (pdf.document.pending.includes(n)) pdf.document.parts[n-1] = page;
      }
    }
    return indexText(pdf.document);
  }
  return decodeText(data, name);
}
