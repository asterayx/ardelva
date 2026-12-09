// 笔记图标：frontmatter 的 icon 属性，写一个 emoji（`icon: 🚀`）或者下面的内置图标名（`icon: star`）。
// 文件树、最近打开、标签页里显示在笔记名前面。网页用 lucide 图标，iOS 用 SF Symbols（Ardelva/Notes/NoteIcons.swift），
// 两边按同一张名字表，改这里时一起改。

/// 内置图标名（顺序就是选择面板里的顺序）
export const NOTE_ICON_NAMES = [
  "star", "flag", "bookmark", "heart", "lightbulb", "target", "sparkles", "trophy",
  "briefcase", "book", "pencil", "calendar", "users", "building", "mail", "phone",
  "code", "chart", "globe", "lock", "shield", "bell", "megaphone", "check",
  "flame", "zap", "coffee", "music", "camera", "home", "pin", "gift",
  "school", "send", "tag", "cart", "money", "leaf", "puzzle", "plane",
  "palette", "wrench", "cloud", "sun", "moon",
] as const;
export type NoteIconName = (typeof NOTE_ICON_NAMES)[number];

const NAMES = new Set<string>(NOTE_ICON_NAMES);

export type NoteIcon = { kind: "icon"; name: NoteIconName } | { kind: "emoji"; text: string };

/// 属性值 → 图标：内置名字，否则取第一个字形（emoji 或一个字）；空的返回 null
export function parseNoteIcon(v: string | null | undefined): NoteIcon | null {
  const s = (v ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
  if (!s) return null;
  if (NAMES.has(s.toLowerCase())) return { kind: "icon", name: s.toLowerCase() as NoteIconName };
  const seg = typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)[Symbol.iterator]().next().value?.segment
    : [...s][0];
  return seg ? { kind: "emoji", text: seg } : null;
}

/// 选择面板里的常用 emoji
export const NOTE_EMOJIS = [
  "📄", "📝", "📌", "📎", "📚", "📖", "🗂️", "📁", "🗒️", "✅", "☑️", "⭐",
  "🚀", "💡", "🎯", "🔥", "⚡", "🏆", "🎉", "💼", "📈", "📊", "💰", "🧾",
  "🤝", "👥", "🧑‍💻", "🏢", "🏠", "🌏", "✈️", "🚗", "📅", "⏰", "📞", "✉️",
  "💬", "🔒", "🔑", "🛠️", "⚙️", "🧪", "🧠", "❤️", "🌱", "☕", "🎵", "📷",
];

/// 改笔记的 icon 属性（null 去掉）；只动这一行，其他属性按原样保留。去掉后 frontmatter 空了就整个去掉
export function withNoteIcon(md: string, icon: string | null): string {
  const v = icon?.trim() || null;
  const line = v ? `icon: ${/^[\s#&*!|>'"%@`{[\-?:,]/.test(v) || /:\s|\s#/.test(v) ? JSON.stringify(v) : v}` : null;
  const m = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(md);
  if (!m) return line ? `---\n${line}\n---\n\n${md}` : md;
  const lines = m[1] === undefined ? [] : m[1].split("\n");
  const i = lines.findIndex((l) => /^icon:/.test(l));
  if (i >= 0) {
    if (line) lines[i] = line;
    else lines.splice(i, 1);
  } else if (line) {
    lines.unshift(line);
  } else {
    return md;
  }
  const rest = md.slice(m[0].length);
  if (!lines.length) return rest.replace(/^\r?\n/, "");
  return `---\n${lines.join("\n")}\n---\n${rest}`;
}
