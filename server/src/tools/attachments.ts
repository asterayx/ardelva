import { decodeText, extOf, pdfText } from "../attach";
import { isChatUpload, uploadKey } from "../attach/keys";
import { chatDocumentKey, saveChatDocument } from "../attach/chat";
import { parseDocument, type DocumentData } from "../attach/document";
import { officeToMarkdown } from "../attach/office";
import { Schema, ToolError, argString, type AgentToolDef, type ToolContext } from "../tool";
import type { Attachment } from "../protocol";
import { documentParams, preparePages, readDocument } from "./document";
import { pageParams, pagedText } from "./pagination";

function selectAttachment(all: Attachment[], args: Record<string, unknown>) {
  const id = argString(args, "attachment_id")?.trim();
  const name = argString(args, "filename");
  const matches = all.filter(a => (!id || a.id === id) && (!name || a.filename.toLowerCase() === name.toLowerCase()));
  if (!matches.length) throw new ToolError("当前对话中找不到该附件，请不带参数调用 read_attachment 查看附件列表。");
  const selection = args.section || Object.keys(documentParams).some(k => args[k] != null);
  if (matches.length === 1 && (id || name || selection)) return matches[0];
  const list = matches.map(a => `${a.filename}（${a.summary || a.kind}） attachment_id=${a.id}`).join("\n");
  return pagedText(name || id ? "有多个同名附件，请按 attachment_id 选择。\n" : "当前对话的附件（最新的在前）\n", list, args);
}

// 老附件没有结构化缓存，缓存缺失或损坏也可以从原文件恢复。
async function cachedDocument(key: string, ctx: ToolContext): Promise<DocumentData | undefined> {
  const bytes = await ctx.readBlob(key);
  if (!bytes) return;
  return parseDocument(new TextDecoder().decode(bytes));
}

async function originalDocument(a: Attachment, bytes: Uint8Array, ctx: ToolContext): Promise<DocumentData> {
  if (a.kind === "pdf") {
    const deps = ctx.docDeps?.() ?? { sandbox: () => null, newId: () => crypto.randomUUID() };
    return (await pdfText(bytes, deps)).document;
  }
  let doc: DocumentData | undefined;
  await officeToMarkdown(bytes, extOf(a.filename), { capture: value => { doc = value; } });
  if (!doc) throw new ToolError("未能提取附件正文");
  return doc;
}

export const readAttachmentTool: AgentToolDef = {
  name: "read_attachment",
  description: "搜索或分段读取当前对话上传的附件（包括历史消息）。不带参数列出附件。用 filename 或 attachment_id 选文件，同名时用 ID。可先用 query 定位，再去掉 query 按 PDF/PPT 页码、Word 章节或段落、Excel 工作表和行列读原文。读全文时保持文件和筛选条件不变，按末尾 offset 续读，省略会从头开始。不要只根据预览下结论。",
  schema: Schema.object({
    filename: Schema.string("附件原文件名，含扩展名"),
    attachment_id: Schema.string("当前对话的附件 ID"),
    section: Schema.string("Word 章节标题，不含 #"),
    ...documentParams,
    ...pageParams,
  }),
  where: "server",
  untrusted: true,
  exploreDomain: "attachment",
  async run(args, ctx) {
    // 只接受当前对话里已有的附件，不能通过工具参数指定存储路径。
    const byId = new Map<string, Attachment>();
    for (const a of ctx.attachments()) {
      if (isChatUpload(a, ctx.userId)) byId.set(a.id, a);
    }
    if (!byId.size) return { text: "当前对话没有上传的附件。" };
    const a = selectAttachment([...byId.values()].reverse(), args);
    if (typeof a === "string") return { text: a };
    const original = () => uploadKey(a.fileKey, ctx.userId) ? ctx.readBlob(a.fileKey) : Promise.resolve(null);
    const key = chatDocumentKey(a, ctx.userId);
    let doc: DocumentData | string | undefined;
    let header = `# ${a.filename}（${a.summary || a.kind}）\n`;
    if (key) {
      const cached = await cachedDocument(key, ctx);
      let parsed = cached;
      if (!parsed) {
        const data = await original();
        if (data) parsed = await originalDocument(a, data, ctx);
      }
      if (parsed) {
        const changed = await preparePages(parsed, args, original, ctx.docDeps?.());
        if (!cached || changed) await saveChatDocument(ctx.env.FILES, key, parsed);
        doc = parsed;
      }
    } else if (a.kind === "text") {
      const data = await original();
      if (data) doc = decodeText(data, a.filename);
    }
    if (doc === undefined) {
      const text = uploadKey(a.textKey, ctx.userId) ? await ctx.readBlob(a.textKey) : null;
      if (!text) throw new ToolError(a.kind === "image" ? "图片没有可搜索的 OCR 文字" : "附件原件和预览都不可用，请重新上传");
      doc = new TextDecoder().decode(text);
      header += a.kind === "image" ? "仅包含图片 OCR 文字。\n" : "原件不可用，仅能读取已保存的预览，可能不完整。\n";
    }
    return { text: readDocument(header, doc, args, argString(args, "section")) };
  },
};
