// 知识库里的两个特殊文件夹：模板、技能。数据还是知识库里的普通文件夹（同步、历史版本、助理都照常用），
// 但不在「文档」文件树里列出，各有自己的管理页（/templates、/skills），侧栏底部固定入口。
import { useMemo } from "react";
import { useNotes, type NoteMeta } from "../../lib/notes";
import { localName } from "../../../src/notes/lang";
import { useNoteSettings } from "./Templates";

export interface SpecialFolders { templates: string; skills: string }

/// 路径在 folder 里（或就是它）
export const inFolder = (path: string, folder: string) => {
  const p = path.toLowerCase(), f = folder.toLowerCase();
  return !!f && (p === f || p.startsWith(f + "/"));
};

export function useSpecialFolders(): SpecialFolders {
  const [s] = useNoteSettings();
  const notes = useNotes((x) => x.notes);
  return useMemo(() => {
    const paths = new Set(Object.values(notes).filter((n) => !n.deleted).map((n) => n.path.toLowerCase()));
    const exists = (p: string) => paths.has(p.toLowerCase()) || [...paths].some((x) => x.startsWith(p.toLowerCase() + "/"));
    return { templates: s.templateFolder, skills: localName("skills", s.lang, exists) };
  }, [s, notes]);
}

/// 是不是模板或技能（文件夹本身或里面的东西）
export const isSpecial = (path: string, f: SpecialFolders) => inFolder(path, f.templates) || inFolder(path, f.skills);

/// 「文档」树里显示的笔记：去掉模板和技能
export const documentsOnly = (notes: NoteMeta[], f: SpecialFolders) => notes.filter((n) => !isSpecial(n.path, f));
