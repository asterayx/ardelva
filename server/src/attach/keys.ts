import type { Attachment } from "../protocol";

// 由服务器分配的上传目录决定缓存位置。客户端不需要同步额外的存储键。
export function uploadKey(key: string | null | undefined, userId: string): key is string {
  const prefix = `u/${userId}/att/`;
  return typeof key === "string" && key.startsWith(prefix) && /^[^/]+\/[^/]+$/.test(key.slice(prefix.length));
}

export function isChatUpload(a: Attachment, userId: string): boolean {
  return uploadKey(a.fileKey, userId) || uploadKey(a.textKey, userId);
}
