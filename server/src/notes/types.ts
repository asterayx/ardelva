// 笔记同步接口的数据结构，定义在 protocol.ts（iOS 的 CloudNoteMeta 等与之对照）
export type { NoteKind, NoteMeta, NoteSaveResult, NoteSaveResult as SaveResult } from "../protocol";
import type { NoteKind } from "../protocol";

export interface TrashItem { id: string; path: string; kind: NoteKind; size: number; deletedAt: number }
/// 回收站里的一项：一次删除（删文件夹时连同里面的内容）；id 用来恢复 / 彻底删除，expiresAt 为 null 表示一直保留
export interface TrashEntry { id: string; path: string; kind: NoteKind; deletedAt: number; expiresAt: number | null; count: number; size: number; items: TrashItem[] }

/// 一次导出（接口返回、pdf_export 事件里的样子）
export interface PdfExport {
  id: string;
  noteId: string;
  path: string;
  title: string;
  status: "pending" | "running" | "done" | "error";
  error?: string;
  /// 下载时的文件名
  name?: string;
  size?: number;
  created: number;
  doneAt?: number;
  /// 笔记（或它嵌入的页面、图片、品牌设置）在生成之后改过：这份 PDF 不是最新的
  stale?: boolean;
}
