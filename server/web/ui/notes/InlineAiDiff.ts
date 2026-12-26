// AI 笔记编辑的文内逐块（Hunk）差异审阅：
// 替代整篇静默替换，将每处改动原位渲染在编辑器里（原文标红删除线 + 建议标绿块 + 逐块「接受 / 忽略」按钮），
// 接受单块或全部接受均通过标准 CodeMirror 事务写回文档，支持 ⌘Z 撤销并走统一 SSOT 自动保存入口。
import { StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { lineDiff } from "../../lib/linediff";
import { t } from "../../lib/i18n";

export interface AiDiffHunk {
  id: string;
  /** 0-based 起始行号（在当前文档中的行号） */
  startLine: number;
  /** 0-based 结束行号（开区间：[startLine, endLine)，纯插入时 endLine === startLine） */
  endLine: number;
  oldLines: string[];
  newLines: string[];
}

export interface InlineAiDiffPayload {
  label?: string;
  hunks: AiDiffHunk[];
}

export const setInlineAiDiff = StateEffect.define<InlineAiDiffPayload | null>();
export const resolveInlineAiHunk = StateEffect.define<{ id: string; accepted: boolean; lineDelta: number }>();

/// 将 before → after 的逐行 diff 聚合成可独立审阅的 Hunk 列表
export function computeDiffHunks(before: string, after: string): AiDiffHunk[] {
  if (before === after) return [];
  const ops = lineDiff(before, after);
  const hunks: AiDiffHunk[] = [];
  let origLine = 0;
  let i = 0;
  let seq = 0;
  while (i < ops.length) {
    if (ops[i].kind === "same") {
      origLine++;
      i++;
      continue;
    }
    const startLine = origLine;
    const oldLines: string[] = [];
    const newLines: string[] = [];
    while (i < ops.length && ops[i].kind !== "same") {
      if (ops[i].kind === "del") {
        oldLines.push(ops[i].text);
        origLine++;
      } else {
        newLines.push(ops[i].text);
      }
      i++;
    }
    hunks.push({
      id: `hunk-${++seq}`,
      startLine,
      endLine: startLine + oldLines.length,
      oldLines,
      newLines,
    });
  }
  return hunks;
}

/// 纯函数：验证并应用单个 Hunk 到文本（行内容不匹配时返回 null，避免误覆盖用户后续编辑）
export function applySingleAiHunk(docText: string, hunk: AiDiffHunk): string | null {
  const lines = docText.split("\n");
  if (hunk.startLine < 0 || hunk.endLine > lines.length) return null;
  const actual = lines.slice(hunk.startLine, hunk.endLine);
  if (actual.length !== hunk.oldLines.length || actual.some((l, idx) => l !== hunk.oldLines[idx])) {
    return null;
  }
  const next = [...lines.slice(0, hunk.startLine), ...hunk.newLines, ...lines.slice(hunk.endLine)];
  return next.join("\n");
}

/// 在编辑器中接受单个 Hunk（可 ⌘Z 撤销），并同步平移剩余 Hunk 行号
export function acceptAiHunkInView(view: EditorView, hunk: AiDiffHunk): boolean {
  if (view.state.readOnly) return false;
  const doc = view.state.doc;
  if (hunk.startLine < 0 || hunk.endLine > doc.lines) return false;
  for (let i = 0; i < hunk.oldLines.length; i++) {
    if (doc.line(hunk.startLine + 1 + i).text !== hunk.oldLines[i]) return false;
  }

  let from: number;
  let to: number;
  let insert: string;

  if (hunk.oldLines.length === 0) {
    // 纯插入：在 startLine 之前插入新行
    if (hunk.startLine >= doc.lines) {
      from = doc.length;
      to = doc.length;
      insert = (doc.length > 0 ? "\n" : "") + hunk.newLines.join("\n");
    } else {
      from = doc.line(hunk.startLine + 1).from;
      to = from;
      insert = hunk.newLines.join("\n") + "\n";
    }
  } else if (hunk.newLines.length === 0) {
    // 纯删除：删掉 [startLine, endLine) 整行（连同相邻换行符）
    const first = doc.line(hunk.startLine + 1);
    const last = doc.line(hunk.endLine);
    if (hunk.endLine < doc.lines) {
      from = first.from;
      to = last.to + 1;
      insert = "";
    } else if (hunk.startLine > 0) {
      from = first.from - 1;
      to = last.to;
      insert = "";
    } else {
      from = first.from;
      to = last.to;
      insert = "";
    }
  } else {
    // 替换 [startLine, endLine)
    const first = doc.line(hunk.startLine + 1);
    const last = doc.line(hunk.endLine);
    from = first.from;
    to = last.to;
    insert = hunk.newLines.join("\n");
  }

  const lineDelta = hunk.newLines.length - hunk.oldLines.length;
  view.dispatch({
    changes: { from, to, insert },
    effects: resolveInlineAiHunk.of({ id: hunk.id, accepted: true, lineDelta }),
    userEvent: "input.ai",
    scrollIntoView: true,
  });
  return true;
}

/// 一次接受全部剩余 Hunk（按行号倒序合并为单次可撤销事务）
export function acceptAllAiHunksInView(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  const st = view.state.field(inlineAiDiffField, false);
  if (!st || !st.hunks.length) return false;
  const docText = view.state.doc.toString();
  let cur = docText;
  const sorted = [...st.hunks].sort((a, b) => b.startLine - a.startLine);
  for (const h of sorted) {
    const next = applySingleAiHunk(cur, h);
    if (next === null) return false;
    cur = next;
  }
  if (cur === docText) {
    view.dispatch({ effects: setInlineAiDiff.of(null) });
    return true;
  }
  let a = 0;
  while (a < docText.length && a < cur.length && docText[a] === cur[a]) a++;
  let b = 0;
  while (b < docText.length - a && b < cur.length - a && docText[docText.length - 1 - b] === cur[cur.length - 1 - b]) b++;
  view.dispatch({
    changes: { from: a, to: docText.length - b, insert: cur.slice(a, cur.length - b) },
    effects: setInlineAiDiff.of(null),
    userEvent: "input.ai",
    scrollIntoView: true,
  });
  return true;
}

class AiHunkWidget extends WidgetType {
  constructor(readonly hunk: AiDiffHunk) { super(); }
  eq(other: AiHunkWidget) {
    return other.hunk.id === this.hunk.id &&
      other.hunk.startLine === this.hunk.startLine &&
      other.hunk.newLines.join("\n") === this.hunk.newLines.join("\n");
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-ai-hunk";
    wrap.contentEditable = "false";

    if (this.hunk.newLines.length > 0) {
      const addBox = document.createElement("div");
      addBox.className = "cm-ai-hunk-add";
      for (const line of this.hunk.newLines) {
        const row = document.createElement("div");
        row.className = "cm-ai-hunk-line";
        const sign = document.createElement("span");
        sign.className = "cm-ai-hunk-sign";
        sign.textContent = "+";
        row.append(sign, document.createTextNode(line || " "));
        addBox.append(row);
      }
      wrap.append(addBox);
    }

    const bar = document.createElement("div");
    bar.className = "cm-ai-hunk-bar";
    const badge = document.createElement("span");
    badge.className = "cm-ai-hunk-tag";
    badge.textContent = this.hunk.newLines.length === 0
      ? t("AI 建议删除 {n} 行", { n: this.hunk.oldLines.length })
      : this.hunk.oldLines.length === 0
        ? t("AI 建议新增 {n} 行", { n: this.hunk.newLines.length })
        : t("AI 建议修改");

    const acceptBtn = document.createElement("button");
    acceptBtn.type = "button";
    acceptBtn.className = "btn sm primary";
    acceptBtn.textContent = t("接受");
    acceptBtn.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    acceptBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      acceptAiHunkInView(view, this.hunk);
    });

    const rejectBtn = document.createElement("button");
    rejectBtn.type = "button";
    rejectBtn.className = "btn sm ghost";
    rejectBtn.textContent = t("忽略");
    rejectBtn.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    rejectBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({ effects: resolveInlineAiHunk.of({ id: this.hunk.id, accepted: false, lineDelta: 0 }) });
    });

    bar.append(badge, acceptBtn, rejectBtn);
    wrap.append(bar);
    return wrap;
  }
  ignoreEvent() { return true; }
}

export interface InlineAiDiffState {
  label?: string;
  hunks: AiDiffHunk[];
  decos: DecorationSet;
}

function buildHunkDecorations(state: EditorState, hunks: AiDiffHunk[]): DecorationSet {
  if (!hunks.length) return Decoration.none;
  const doc = state.doc;
  const out: Range<Decoration>[] = [];
  for (const h of hunks) {
    for (let ln = h.startLine; ln < h.endLine && ln < doc.lines; ln++) {
      out.push(Decoration.line({ class: "cm-ai-hunk-del" }).range(doc.line(ln + 1).from));
    }
    const anchorLine = Math.min(Math.max(1, h.endLine > h.startLine ? h.endLine : h.startLine + 1), doc.lines);
    const pos = h.endLine > h.startLine ? doc.line(anchorLine).to : (h.startLine >= doc.lines ? doc.length : doc.line(anchorLine).from);
    const side = h.endLine > h.startLine ? 1 : -1;
    out.push(Decoration.widget({ widget: new AiHunkWidget(h), block: true, side }).range(pos));
  }
  return Decoration.set(out, true);
}

export const inlineAiDiffField = StateField.define<InlineAiDiffState>({
  create: () => ({ hunks: [], decos: Decoration.none }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setInlineAiDiff)) {
        if (!e.value || !e.value.hunks.length) return { hunks: [], decos: Decoration.none };
        return {
          label: e.value.label,
          hunks: e.value.hunks,
          decos: buildHunkDecorations(tr.state, e.value.hunks),
        };
      }
      if (e.is(resolveInlineAiHunk)) {
        const idx = value.hunks.findIndex((h) => h.id === e.value.id);
        if (idx < 0) return value;
        const resolved = value.hunks[idx];
        const nextHunks = value.hunks
          .filter((h) => h.id !== e.value.id)
          .map((h) =>
            h.startLine >= resolved.endLine && e.value.lineDelta !== 0
              ? { ...h, startLine: h.startLine + e.value.lineDelta, endLine: h.endLine + e.value.lineDelta }
              : h,
          );
        return {
          label: nextHunks.length ? value.label : undefined,
          hunks: nextHunks,
          decos: buildHunkDecorations(tr.state, nextHunks),
        };
      }
    }
    // 用户在审阅期间手动修改文档且非本扩展触发的 AI 接受：清空过期 Hunk，避免错位
    if (tr.docChanged && value.hunks.length > 0) {
      return { hunks: [], decos: Decoration.none };
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
});

export function inlineAiDiffExtension(): Extension {
  return [inlineAiDiffField];
}
