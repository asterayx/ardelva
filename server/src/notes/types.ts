// 笔记同步接口的数据结构（服务器、网页共用；iOS 的 NoteMeta 与之对应）

export type NoteKind = "md" | "file" | "dir";

/// 同步清单里的一项（不含内容）
export interface NoteMeta {
  id: string;
  path: string;
  kind: NoteKind;
  rev: number;
  seq: number;
  hash: string;
  size: number;
  mtime: number;
  deleted: boolean;
  title: string;
  tags: string[];
}

/// 保存一篇 Markdown 的结果
export interface SaveResult {
  note: NoteMeta;
  /// 最终内容和提交的不一样时返回（自动合并了别处的修改，或发生冲突时服务器上的版本）
  content?: string;
  merged?: boolean;
  /// 冲突：提交的内容存成了这个副本
  conflict?: NoteMeta;
}

