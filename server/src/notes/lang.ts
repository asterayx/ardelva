// 笔记内容的语言：app 写进笔记库的东西（默认模板、手帐的小节标题、默认文件夹名、邮件详情页、会议笔记、AI 对话导出、技能文件夹…）
// 按写入那一刻账号的语言（settings.language）来写；已经写好的笔记不改、不搬。
// 读的时候两种语言都认（见 pagetypes / pages / journal / todo 里的别名），中文是内部的规范值。
// 网页和服务器共用；iOS 按同样的规则实现（NotePaths / NotesStore）。
//
// 默认文件夹名的规则（两条，iOS 一样）：
// 1. 有设置项的文件夹（模板、日记、日记模板名、会议）：设置为空时用当前语言的默认名。
//    账号切换语言时（服务器处理 settings 操作），还没设置过的项，如果「旧语言的默认文件夹」在笔记库里已经存在，
//    就把设置固定成旧的默认名（pinFolderSettings），老用户切换语言后继续用原来的文件夹；还不存在的跟着新语言走。
// 2. 没有设置项的文件夹（附件、技能、AI 对话、会议转写、邮件文件夹的默认值、邮件待办文件）：localName——
//    中文账号一律用中文名；英文账号如果中文名的那个文件夹（文件）已经存在就继续用它，否则用英文名。
//    不用存设置，切换语言后也不会把已有的东西「丢」在旧文件夹里。

export type NoteLang = "zh" | "en";

/// 账号设置 → 笔记内容的语言（没设置时是中文）
export const noteLang = (s?: { language?: string | null } | null): NoteLang => (s?.language === "en" ? "en" : "zh");

/// 新账号还没选语言时，按第一个请求的 Accept-Language（浏览器、手机系统的语言）定下来：
/// 排在最前（q 最高）的是中文就用中文，是别的语言就用英文；没有这个头时返回 null（等下一个请求）
export function langFromAcceptLanguage(header: string | null | undefined): NoteLang | null {
  const ranked = (header ?? "").split(",").map((part, i) => {
    const [tag, ...params] = part.trim().split(";");
    const q = Number(params.map((p) => /^\s*q=([\d.]+)/.exec(p)?.[1]).find(Boolean) ?? 1);
    return { tag: tag.trim(), q: Number.isFinite(q) ? q : 0, i };
  }).filter((x) => x.tag && x.tag !== "*" && x.q > 0).sort((a, b) => b.q - a.q || a.i - b.i);
  if (!ranked.length) return null;
  return /^zh\b/i.test(ranked[0].tag) ? "zh" : "en";
}

/// 默认文件夹（和文件）名
export const FOLDER_NAMES = {
  zh: {
    templates: "模板", daily: "日记", dailyTemplate: "日记", meetings: "会议", transcripts: "转写",
    attachments: "附件", skills: "技能", mail: "邮件", mailTodo: "邮件待办", aiChats: "AI 对话", inspiration: "灵感", unsorted: "待整理",
  },
  en: {
    templates: "Templates", daily: "Journal", dailyTemplate: "Journal", meetings: "Meetings", transcripts: "Transcripts",
    attachments: "Attachments", skills: "Skills", mail: "Mail", mailTodo: "Mail tasks", aiChats: "AI chats", inspiration: "Inspiration", unsorted: "Unsorted",
  },
} as const;
export type FolderKind = keyof typeof FOLDER_NAMES.zh;

/// 没有设置项的文件夹（或文件）名：中文账号用中文名；英文账号中文名的已经存在就用它，否则用英文名。
/// exists(相对路径)：笔记库里有没有这个文件夹 / 文件（parent 是所在文件夹，比如会议文件夹下的「转写」；文件名不带 .md，exists 收到的路径带 .md 由调用方决定）
export function localName(kind: FolderKind, lang: NoteLang, exists: (path: string) => boolean, parent = ""): string {
  const zh = FOLDER_NAMES.zh[kind];
  if (lang === "zh") return zh;
  const p = (n: string) => (parent ? `${parent}/${n}` : n);
  return exists(p(zh)) ? zh : FOLDER_NAMES.en[kind];
}

/// 有设置项的笔记文件夹（AppSettings 里的键 → 文件夹种类）
const PINNED: [key: "notesTemplateFolder" | "notesDailyFolder" | "notesMeetingFolder", kind: FolderKind][] = [
  ["notesTemplateFolder", "templates"], ["notesDailyFolder", "daily"], ["notesMeetingFolder", "meetings"],
];

type FolderSettings = {
  language?: string | null;
  notesTemplateFolder?: string | null; notesDailyFolder?: string | null; notesDailyTemplate?: string | null; notesMeetingFolder?: string | null;
};

const unset = (v: string | null | undefined) => v === null || v === undefined || !v.trim().replace(/^\/+|\/+$/g, "");

/// 账号语言从 prev 变成 next 时要补上的设置：还没设置（为空）的文件夹，旧语言的默认文件夹已经存在就固定成它。
/// 日记文件夹的空字符串表示放在最外层，算设置过。日记模板名：模板文件夹（固定之后的）里有旧语言的默认日记模板就固定。
/// exists(相对路径)：笔记库里有没有这个文件夹或文件（文件带 .md）。语言没变返回空对象
export function pinFolderSettings(prev: FolderSettings, next: FolderSettings, exists: (path: string) => boolean): Partial<Omit<FolderSettings, "language">> {
  const from = noteLang(prev), to = noteLang(next);
  if (from === to) return {};
  const out: Partial<Omit<FolderSettings, "language">> = {};
  for (const [key, kind] of PINNED) {
    const v = next[key];
    const isUnset = key === "notesDailyFolder" ? v === null || v === undefined : unset(v);
    const old = FOLDER_NAMES[from][kind];
    if (isUnset && old !== FOLDER_NAMES[to][kind] && exists(old)) out[key] = old;
  }
  if (unset(next.notesDailyTemplate)) {
    const tf = (out.notesTemplateFolder ?? (unset(next.notesTemplateFolder) ? FOLDER_NAMES[to].templates : next.notesTemplateFolder!)).trim().replace(/^\/+|\/+$/g, "");
    const old = FOLDER_NAMES[from].dailyTemplate;
    if (old !== FOLDER_NAMES[to].dailyTemplate && exists(`${tf}/${old}.md`)) out.notesDailyTemplate = old;
  }
  return out;
}

/// 由一组路径（笔记、文件夹）得到 exists：路径本身或它下面有东西（不分大小写）。网页用笔记清单判断
export function existsIn(paths: Iterable<string>): (path: string) => boolean {
  const keys = [...paths].map((p) => p.normalize("NFC").toLowerCase());
  return (path: string) => {
    const k = path.normalize("NFC").toLowerCase().replace(/^\/+|\/+$/g, "");
    return keys.some((x) => x === k || x.startsWith(k + "/"));
  };
}
