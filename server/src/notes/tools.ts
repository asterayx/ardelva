import type { NotesService, NoteTaskItem } from "./index";
import { fmtSize } from "./formatSize";
import type { AgentToolDef } from "../tool";
import { pageParams } from "../tools/pagination";
import { documentParams, readDocument } from "../tools/document";
import { diagnoseEditMismatch } from "../tools/edit-match";
import { ToolError, argString } from "../tool";
import { withParent, pageResultText } from "./pages";
import { BUILTIN_TYPES } from "./pagetypes";
import { extractSubpath, parseSubpath } from "./structure";
import type { SaveResult } from "./types";
import { GROUP_LABEL, GROUP_ORDER, PRIORITY_NAME, compareTasks, parseTaskLine, runTaskQuery, taskGroup, type DateField } from "./todo";
import { baseName, linkKey, normalizePath, pathKey, resolveLink } from "./paths";

const BUILTIN_TYPE_NAMES = BUILTIN_TYPES.map((t) => `${t.type}（${t.category}）`).join("、");

// MARK: 给助理用的工具：读、新建、修改都直接做（笔记有历史版本，可以退回）；删除、移动已有笔记需要用户确认。
// 改内容的工具标了 reversible：这一轮读过网页等外部内容时也直接执行（有历史版本兜底）；删除、移动照旧确认

const LOCAL_NOTE_DESC: Record<string, string> = {
  note_list: "列出用户当前浏览器个人知识库里的笔记和文件夹（可按文件夹筛选），带标题和标签。",
  note_search: "在用户当前浏览器的个人知识库里按关键词搜索 Markdown 笔记，返回路径和片段。用户提到「我的笔记」「我记过」时先搜索。",
  note_read: "读取用户当前浏览器个人知识库里的 Markdown 笔记正文（路径可带 #标题 或 #^块ID 读章节/段落）。",
  note_create: "在用户当前浏览器的个人知识库新建 Markdown 笔记，path 可带文件夹。长文可先新建再用 note_append 分段追加。只写文字，不复制对话附件。浏览器会自动保存，收到成功结果后才能说已保存。",
  note_append: "在用户当前浏览器的个人知识库向已有笔记追加 Markdown 正文。只写文字，不复制对话附件。浏览器会自动保存，收到成功结果后才能说已保存。",
};

// 本机笔记由发起对话的浏览器直接读写，不向模型提供服务器上的另一套笔记。
export function localNoteTools(tools: AgentToolDef[]): AgentToolDef[] {
  return tools.filter(t => t.name in LOCAL_NOTE_DESC).map(({name, schema}) => {
    const write = name === "note_create" || name === "note_append";
    return {
      name,
      schema,
      where: "client",
      sideEffect: write,
      ...(write ? { reversible: true } : {}),
      description: LOCAL_NOTE_DESC[name],
    };
  });
}

const fixPath = (raw: string) => {
  const p = normalizePath(raw.endsWith(".md") ? raw : `${raw}.md`);
  if (!p) throw new ToolError("路径不合法");
  return p;
};

export async function writeAssistantNote(notes: NotesService, name: "note_create" | "note_append",
  args: Record<string, unknown>, ctx?: { convId: string }): Promise<SaveResult> {
  const raw = argString(args, "path") ?? "";
  const body = argString(args, "content") ?? "";
  if (name === "note_create") {
    const path = fixPath(raw);
    if (notes.occupied(path)) throw new ToolError(`「${path}」已经存在。换一个名字，或用 note_append 追加`);
    const parent = (argString(args, "parent") ?? "").trim().replace(/^\[\[|\]\]$/g, "").replace(/\.md$/i, "");
    const content = await notes.embedChatFiles(body, ctx, true);
    return notes.saveMd({ path, baseRev: 0, content: parent ? withParent(content, parent, notes.lang()) : content }, "助理");
  }
  const r = needMarkdown(notes, raw);
  const cur = r.content ?? "";
  const add = await notes.embedChatFiles(body, ctx);
  const text = cur + (cur && !cur.endsWith("\n") ? "\n\n" : cur ? "\n" : "") + add + (add.endsWith("\n") ? "" : "\n");
  return notes.saveMd({ id: r.id, path: r.path, baseRev: r.rev, content: text }, "助理");
}

function needMarkdown(notes: NotesService, raw: unknown) {
  const text = typeof raw === "string" ? raw.trim().replace(/^\[\[|\]\]$/g, "").trim() : "";
  const exact = text ? notes.find({ path: text }) : null;
  let r = exact && !exact.deleted && exact.kind === "md"
    ? exact
    : (text && !/\.md$/i.test(text) ? notes.find({ path: `${text}.md` }) : null) ?? exact;
  // 完整路径指向明确目录。即使别处只有一篇同名笔记，也不能代替目标。
  if ((!r || r.deleted) && text && !/[\\/]/.test(text)) {
    const mdPaths = notes.mdPaths();
    const key = linkKey(text);
    const matches = mdPaths.filter((p) => linkKey(p) === key);
    if (matches.length > 1) {
      throw new ToolError(`找到多篇同名笔记「${text}」，请提供完整路径：${matches.join("、")}`);
    }
    const hit = resolveLink(text, mdPaths);
    if (hit) r = notes.find({ path: hit });
  }
  if (!r || r.deleted) throw new ToolError(`没有找到笔记「${raw}」。可以先用 note_search 或 note_list 查找`);
  if (r.kind !== "md") throw new ToolError(`「${r.path}」不是 Markdown 笔记`);
  return r;
}

export function noteTools(notes: NotesService): AgentToolDef[] {
  const need = (raw: unknown) => needMarkdown(notes, raw);
  const done = (r: SaveResult, verb: string) => {
    notes.notify();
    if (r.conflict) return { text: `笔记在你修改期间被用户改过，没有覆盖；你的内容另存为「${r.conflict.path}」。` };
    return { text: `${verb}「${r.note.path}」${r.merged ? "（已和用户刚才的修改自动合并）" : ""}。可以用 [[${baseName(r.note.path)}]] 引用它。` };
  };
  return [
    {
      name: "note_search",
      description: "在用户的笔记库（Markdown 知识库）里按关键词搜索，返回路径和片段。用户提到「我的笔记」「我记过」时先搜索。语义上的回忆也可以用 search_memory（documents 范围包含笔记）。",
      schema: { type: "object", properties: { query: { type: "string", description: "关键词，空格分隔多个" } }, required: ["query"] },
      where: "server",
      run: async (a) => {
        const hits = notes.search(argString(a, "query") ?? "", 15);
        return { text: hits.length ? hits.map((h) => `- ${h.note.path}（${h.note.title}）\n  ${h.snippet}`).join("\n") : "没有找到。" };
      },
    },
    {
      name: "note_list",
      description: "列出笔记库里的文件（可以只看某个文件夹），带标题和标签。",
      schema: { type: "object", properties: { folder: { type: "string", description: "文件夹路径，不填为全部" }, offset: { type: "integer", minimum: 0, description: "分页偏移，每页最多 300 项" } } },
      where: "server",
      run: async (a) => {
        const f = normalizePath(argString(a, "folder") ?? "");
        const all = notes.listMetadata().filter((r) => !f || pathKey(r.path).startsWith(pathKey(f) + "/"));
        if (!all.length) return { text: "笔记库是空的。" };
        const offset = a.offset ?? 0;
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new ToolError("offset 必须是非负整数");
        const lines = all.slice(offset, offset + 300).map((r) => r.kind === "dir" ? `- ${r.path}/` : `- ${r.path}${r.kind === "md" && r.title !== baseName(r.path) ? `（${r.title}）` : ""}${r.tags.length ? ` ${r.tags.map((t) => "#" + t).join(" ")}` : ""}`);
        return { text: lines.join("\n") + (all.length > offset + 300 ? `\n…共 ${all.length} 项，继续请传 offset=${offset + 300}` : "") };
      },
    },
    {
      name: "note_pages",
      description: [
        "按条件查找笔记页面（按类型、文件夹、标签、链接、属性、日期），返回日期、路径、类型和开头一段。适合「最近的会议记录」「华东机械相关的页面」「状态是草稿的文章」这类问题；按内容搜索用 note_search。",
        "条件每行一个：type: 会议, 邮件 / folder: 客户 / tag: 重要 / links: [[华东机械]]（链接到某篇）/ where: 状态 = 草稿（= != > < >= <= 包含）/ from: 2026-11-01 / to: 2026-11-30 / days: 30 / sort: date desc / limit: 20。",
        `页面的类型（属性 type）：${BUILTIN_TYPE_NAMES}，以及用户在模板里定义的类型。`,
      ].join("\n"),
      schema: { type: "object", properties: { query: { type: "string", description: "查询条件，每行一个" } }, required: ["query"] },
      where: "server",
      run: async (a) => {
        const src = argString(a, "query") ?? "";
        const r = notes.queryPages(src);
        return { text: `今天是 ${notes.today()}。${r.errors.length ? `（看不懂的条件已忽略：${r.errors.join("；")}）\n` : ""}${pageResultText(r)}` };
      },
    },
    {
      name: "note_read",
      description: "读取笔记或笔记库附件（PDF、Word、Excel、PPT、文本）的文字。可先用 query 搜索定位，再按 PDF/PPT 页码 pages、Word 段落 paragraphs 或 Excel 的 sheet、rows、columns 读原文。笔记和 Word 路径加「#标题」读章节，笔记加「#^块ID」读一段。长内容分段返回，续读时保持路径和筛选条件不变，按结果末尾的 offset 继续读到结尾。省略 offset 会从头读。",
      schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "笔记或附件路径，例如「读书/思考快与慢.md」「读书/思考快与慢#要点」「资料/规格.pdf」" },
          ...pageParams,
          ...documentParams,
        },
        required: ["path"],
      },
      where: "server",
      run: async (a, ctx) => {
        const full = argString(a, "path") ?? "";
        const hash = full.indexOf("#");
        const raw = hash >= 0 ? full.slice(0, hash) : full;
        const sub = hash >= 0 ? full.slice(hash + 1) : undefined;
        let r = notes.find({ path: raw }) ?? notes.find({ path: raw + ".md" });
        if ((!r || r.deleted) && !/[\\/]/.test(raw)) {
          const hit = resolveLink(raw, notes.mdPaths());
          r = hit ? notes.find({path: hit}) : null;
        }
        if (!r || r.deleted) throw new ToolError(`没有找到笔记「${raw}」`);
        if (r.kind === "dir") return { text: `「${r.path}」是文件夹，可以用 note_list 看里面有什么。` };
        if (r.kind !== "md") {
          const t = await notes.readable(r, a, ctx).catch((e: Error) => ({ att: null, text: null, error: e.message }));
          if ("error" in t) return { text: `「${r.path}」是附件（${fmtSize(r.size)}），没能读取：${t.error}` };
          if (!t.text) return { text: `「${r.path}」是附件（${t.att.summary ?? fmtSize(r.size)}），里面没有能读出的文字${t.att.kind === "image" ? "。这是图片，工具看不到图片内容；可以请用户在笔记旁的助理侧栏里把它勾选为输入" : ""}。` };
          return { text: readDocument(`# ${r.path}${sub ? "#" + sub : ""}（附件 · ${t.att.summary ?? fmtSize(r.size)}）\n`, t.text, a, sub) };
        }
        if (!ctx.offlineReadOnly) notes.markRead(r.id);
        if (sub && (parseSubpath(sub).heading || parseSubpath(sub).block)) {
          const part = extractSubpath(r.content ?? "", sub);
          if (part === null) throw new ToolError(`「${r.path}」里没有「${sub}」`);
          return { text: readDocument(`# ${r.path}#${sub}\n`, part, a) };
        }
        return { text: readDocument(`# ${r.path}\n`, r.content ?? "", a) };
      },
    },
    {
      name: "note_create",
      description: "在用户的笔记库里新建一篇 Markdown 笔记，用于把对话中的结论、整理的资料、清单等保存下来；用户要 Markdown、文字稿、文档而没有指定别的格式时也用它（存进笔记库可以直接看，不要生成 .md 附件）。内容很长（大约超过 6000 字）时不要一次写完：先新建并写开头一段，再用 note_append 依次追加。可以用 [[笔记名]] 链接其他笔记、用 #标签 分类。路径已存在时会失败（改已有笔记用 note_append / note_edit）。如果对话已生成 Markdown 文件（如链接译文），要把它直接存为这篇笔记，正文只写 ![[文件名.md]]。对话里生成的文件（代码沙盒画的图表图片、网页 .html、.svg 等）要放进笔记时，在内容里单独一行写 ![[文件名]]（生成时的文件名），会自动复制进笔记的「附件」并嵌入显示。",
      schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "路径，可带文件夹，例如「旅行/京都行程.md」" },
          content: { type: "string", description: "Markdown 正文" },
          parent: { type: "string", description: "可选：上级页面的名字（写进属性「上级」，这篇就成了它的子页面）。从某篇页面里拆出、展开出来的新页面填那一篇" },
        },
        required: ["path", "content"],
      },
      where: "server",
      sideEffect: true,
      reversible: true,
      run: async (a, ctx) => done(await writeAssistantNote(notes, "note_create", a, ctx), "已新建"),
    },
    {
      name: "note_append",
      description: "在已有笔记末尾追加内容（直接写入，笔记有历史版本可以退回）。对话里生成的文件（代码沙盒画的图表图片、网页 .html、.svg 等）要放进笔记时，在内容里单独一行写 ![[文件名]]（生成时的文件名），会自动复制进笔记的「附件」并嵌入显示。",
      schema: { type: "object", properties: { path: { type: "string" }, content: { type: "string", description: "追加的 Markdown" } }, required: ["path", "content"] },
      where: "server",
      sideEffect: true,
      reversible: true,
      run: async (a, ctx) => done(await writeAssistantNote(notes, "note_append", a, ctx), "已追加到"),
    },
    {
      name: "note_jot",
      description: "记一条随手记到用户今天的手帐（日记）的「随手记」一节，自动加上当前时间；没有今天的手帐就新建。只在用户明确让你记下一件事时用（「记一下…」「记到手帐」）；不要自己把问答的结论、改笔记的过程记进去。一条讲一件事，简短；长内容用 note_create 新建页面，再记一条链接过去。",
      schema: { type: "object", properties: { text: { type: "string", description: "这一条的内容（Markdown，可以带 [[链接]]、#标签）" } }, required: ["text"] },
      where: "server",
      sideEffect: true,
      reversible: true,
      run: async (a) => done(await notes.jot(argString(a, "text") ?? "", "助理"), "已记到"),
    },
    {
      name: "note_daily_append",
      description: "把内容记到用户今天的日记里（没有就按日记模板新建）。用户说「记到今天的日记」「写进日记」时用。",
      schema: { type: "object", properties: { content: { type: "string", description: "追加的 Markdown" } }, required: ["content"] },
      where: "server",
      sideEffect: true,
      reversible: true,
      run: async (a, ctx) => {
        const p = notes.dailyNotePath();
        if (!p) throw new ToolError("日记的文件夹或文件名格式设置不合法");
        const add = await notes.embedChatFiles(argString(a, "content") ?? "", ctx);
        const r = notes.find({path: p});
        if (r && !r.deleted) {
          const cur = r.content ?? "";
          const text = cur + (cur && !cur.endsWith("\n") ? "\n\n" : cur ? "\n" : "") + add + (add.endsWith("\n") ? "" : "\n");
          return done(await notes.saveMd({ id: r.id, path: r.path, baseRev: r.rev, content: text }, "助理"), "已追加到");
        }
        const base = notes.renderDaily(p);
        const text = base + (base && !base.endsWith("\n") ? "\n\n" : base ? "\n" : "") + add + (add.endsWith("\n") ? "" : "\n");
        return done(await notes.saveMd({ path: p, baseRev: 0, content: text }, "助理"), "已新建今天的日记");
      },
    },
    {
      name: "note_tasks",
      description: "查用户笔记里的待办（Obsidian Tasks 写法：📅 到期、⏳ 计划、🛫 开始、🔁 重复、⏫ 优先级）。默认列出没完成的，按已过期 / 今天 / 明天 / 7 天内 / 以后 / 无日期分组。" +
        "可以给 query（每行一个条件，例如 due before 2026-12-10、tag includes 工作、path includes 项目、done、priority is high、limit 20），日期可以写 today / tomorrow。",
      schema: { type: "object", properties: { query: { type: "string", description: "查询条件，每行一个；不填为全部未完成" } } },
      where: "server",
      run: async (a) => {
        const today = notes.today();
        const all = notes.allTasks();
        const fmt = (t: NoteTaskItem) => `- [${t.status}] ${t.text || "（空）"}${t.priority ? `（优先级${PRIORITY_NAME[t.priority]}）` : ""}${t.due ? ` 到期 ${t.due}` : ""}${t.scheduled ? ` 计划 ${t.scheduled}` : ""}${t.start ? ` 开始 ${t.start}` : ""}${t.recurrence ? ` 重复 ${t.recurrence}` : ""}${t.doneDate ? ` 完成 ${t.doneDate}` : ""} —「${t.path}」第 ${t.line + 1} 行`;
        const query = argString(a, "query")?.trim();
        if (query) {
          const r = runTaskQuery(all, query, today);
          const head = `今天是 ${today}。找到 ${r.total} 条${r.tasks.length < r.total ? `，列出前 ${r.tasks.length} 条` : ""}${r.errors.length ? `（看不懂的条件已忽略：${r.errors.join("；")}）` : ""}：`;
          return { text: r.tasks.length ? `${head}\n${r.tasks.map(fmt).join("\n")}` : `今天是 ${today}。没有符合条件的待办${r.errors.length ? `（看不懂的条件：${r.errors.join("；")}）` : ""}。` };
        }
        const groups = new Map<string, NoteTaskItem[]>();
        let hidden = 0;
        for (const t of all) {
          if (t.done || t.cancelled) continue;
          const g = taskGroup(t, today);
          if (!g) { hidden++; continue; }
          groups.set(g, [...(groups.get(g) ?? []), t]);
        }
        if (!groups.size) return { text: `今天是 ${today}。没有未完成的待办${hidden ? `（另有 ${hidden} 条还没到开始日期）` : ""}。` };
        const parts = GROUP_ORDER.filter((g) => groups.has(g)).map((g) => `## ${GROUP_LABEL[g]}\n${groups.get(g)!.sort(compareTasks).slice(0, 50).map(fmt).join("\n")}`);
        return { text: `今天是 ${today}。\n\n${parts.join("\n\n")}${hidden ? `\n\n另有 ${hidden} 条还没到开始日期。` : ""}` };
      },
    },
    {
      name: "note_task_update",
      description: "修改一条待办：勾选完成或取消完成（有 🔁 重复的会自动生成下一次），或者设置 / 清除到期、计划、开始日期。先用 note_tasks 找到它所在的笔记和行号。",
      schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "笔记路径" },
          line: { type: "integer", description: "行号（从 1 开始，note_tasks 给出的）" },
          action: { type: "string", enum: ["toggle", "set_date"], description: "toggle：切换完成状态；set_date：改日期" },
          field: { type: "string", enum: ["due", "scheduled", "start"], description: "set_date 时改哪个日期" },
          date: { type: "string", description: "YYYY-MM-DD；留空表示清除" },
        },
        required: ["path", "line", "action"],
      },
      where: "server",
      sideEffect: true,
      reversible: true,
      run: async (a) => {
        const r = need(argString(a, "path"));
        const line = Math.floor(Number(a.line)) - 1;
        const raw = (r.content ?? "").split("\n")[line]?.replace(/\r$/, "");
        if (raw === undefined || !parseTaskLine(raw)) throw new ToolError(`「${r.path}」第 ${line + 1} 行不是待办，请先用 note_tasks 查一下`);
        if (argString(a, "action") === "set_date") {
          const field = (argString(a, "field") ?? "due") as DateField;
          const date = argString(a, "date")?.trim() || null;
          return done(await notes.setTaskDateIn({ id: r.id, line, raw, field, value: date }, "助理"), date ? `已把${field === "due" ? "到期" : field === "scheduled" ? "计划" : "开始"}日期设为 ${date}：` : "已清除日期：");
        }
        return done(await notes.toggleTaskIn({ id: r.id, line, raw }, "助理"), "已切换完成状态：");
      },
    },
    {
      name: "note_edit",
      description: "修改已有笔记（直接写入，笔记有历史版本可以退回；改完用一两句话告诉用户改了什么）。给 old_text + new_text 替换其中一段（old_text 必须在笔记里只出现一次）；或给 content 整篇替换。对话里生成的文件（代码沙盒画的图表图片、网页 .html、.svg 等）要放进笔记时，在内容里单独一行写 ![[文件名]]（生成时的文件名），会自动复制进笔记的「附件」并嵌入显示。",
      schema: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string", description: "要替换的原文（逐字一致）" },
          new_text: { type: "string", description: "替换成的内容" },
          content: { type: "string", description: "整篇替换时的新内容" },
        },
        required: ["path"],
      },
      where: "server",
      sideEffect: true,
      reversible: true,
      run: async (a, ctx) => {
        const r = need(argString(a, "path"));
        const cur = r.content ?? "";
        let text: string;
        const old = argString(a, "old_text");
        if (old !== undefined && old !== "") {
          let targetOld = old;
          let preserveCRLF = false;
          let n = cur.split(targetOld).length - 1;
          if (n === 0 && cur.includes("\r\n") && !old.includes("\r\n") && old.includes("\n")) {
            const crlfOld = old.replace(/\n/g, "\r\n");
            const crlfCount = cur.split(crlfOld).length - 1;
            if (crlfCount === 1) {
              targetOld = crlfOld;
              preserveCRLF = true;
              n = 1;
            }
          }
          if (n !== 1) {
            throw new ToolError(diagnoseEditMismatch(cur, old, n, {
              notFoundBase: "笔记里没有找到 old_text，请核对原文或用 note_read 读取原文",
              multipleBase: (count) => `old_text 出现了 ${count} 次，请包含更多上下文`,
            }));
          }
          const rawNew = await notes.embedChatFiles(argString(a, "new_text") ?? "", ctx);
          const nt = preserveCRLF ? rawNew.replace(/\r?\n/g, "\r\n") : rawNew;
          text = cur.replace(targetOld, () => nt);
        } else if (typeof a.content === "string") text = await notes.embedChatFiles(a.content, ctx);
        else throw new ToolError("请给出 old_text + new_text，或 content");
        return done(await notes.saveMd({ id: r.id, path: r.path, baseRev: r.rev, content: text }, "助理"), "已修改");
      },
    },
    {
      name: "note_move",
      description: "重命名或移动笔记、附件或文件夹（需要用户确认），其他笔记里指向它的 [[链接]] 会自动更新。",
      schema: { type: "object", properties: { path: { type: "string" }, to: { type: "string", description: "新路径" } }, required: ["path", "to"] },
      where: "server",
      sideEffect: true,
      needsApproval: () => true,
      run: async (a) => {
        const path = normalizePath(argString(a, "path") ?? "");
        if (!path) throw new ToolError("路径不合法");
        const r = notes.find({ path });
        const to = argString(a, "to") ?? "";
        const res = await notes.move({ from: path }, r?.kind === "md" ? fixPath(to) : to, "助理");
        return { text: `已移动到「${res.moved[0]?.path}」${res.relinked.length ? `，更新了 ${res.relinked.length} 篇笔记里的链接` : ""}。` };
      },
    },
    {
      name: "note_delete",
      description: "删除笔记（需要用户确认；删掉的笔记进回收站，保留期内可以恢复）。",
      schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      where: "server",
      sideEffect: true,
      needsApproval: () => true,
      run: async (a) => {
        const r = need(argString(a, "path"));
        await notes.remove({ id: r.id }, r.rev, "助理");
        return { text: `已删除「${r.path}」，放进了回收站。` };
      },
    },
  ];
}

// Folder tools execute only on the initiating device, against its bound folder ID.
export function localFolderTools(tools: AgentToolDef[]): AgentToolDef[] {
  return tools.filter(t => ["note_list", "note_read", "note_create", "note_append", "note_edit", "note_move", "note_delete"].includes(t.name))
    .map(t => ({name: "folder_" + t.name, schema: t.name === "note_read"
      ? { type: "object", properties: { path: { type: "string" } }, required: ["path"] } : t.schema,
      description: (t.name === "note_read" ? "按路径读取本机笔记。" : t.description) + " 仅操作当前工作文件夹内的本机资料；工具名使用 folder_ 前缀。",
      where: "client", sideEffect: t.sideEffect, reversible: t.reversible, needsApproval: () => !!t.sideEffect}));
}
