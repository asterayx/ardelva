import type { Attachment } from "../protocol";
import type { DocumentData } from "./document";
import { processAttachment, type AttachmentDeps } from "./index";
import { uploadKey } from "./keys";

export function chatDocumentKey(a: Attachment, userId: string): string | undefined {
  if ((a.kind === "pdf" || a.kind === "office") && uploadKey(a.fileKey, userId)) {
    return a.fileKey + "/document-v1.json";
  }
}

// 缓存写入失败时仍保留原文件和预览，第一次读取时可从原件补建。
export async function saveChatDocument(bucket: R2Bucket, key: string, doc: DocumentData) {
  try {
    await bucket.put(key, JSON.stringify(doc), { httpMetadata: { contentType: "application/json" } });
  } catch (error) {
    console.warn("attachment cache", error);
  }
}

export async function processChatAttachment(data: Uint8Array, name: string, type: string, deps: AttachmentDeps, bucket: R2Bucket, userId: string) {
  let doc: DocumentData | undefined;
  const att = await processAttachment(data, name, type, { ...deps, capture: value => { doc = value; } });
  const key = chatDocumentKey(att, userId);
  if (key && doc) await saveChatDocument(bucket, key, doc);
  return att;
}
