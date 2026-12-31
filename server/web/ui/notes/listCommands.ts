// 编辑器里的列表操作：工具栏「列表 / 编号 / 待办」对选中的每一行生效（再点一次变回普通文字）、
// Tab / Shift+Tab 缩进或退回列表项（表格、代码块、普通文字照旧），删除或回车增删列表项后有序列表自动重新编号。
// 规则在 src/notes/lists.ts（纯函数，有单元测试）。回车续写列表、空项回车结束列表 / 退回一级由 @codemirror/lang-markdown 负责。
import { EditorState, Prec, type StateCommand, type TransactionSpec, type ChangeSpec, type Extension, type Text, type Transaction } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { insertNewlineContinueMarkupCommand } from "@codemirror/lang-markdown";
import { indentList, parseListLine, renumber, toggleList, groupStart, type ListKind } from "../../../src/notes/lists";

/// 选区覆盖的行（从 0 数）；选区结束在某行开头时不算那一行
function selectedLines(state: EditorState): [number, number] {
  const r = state.selection.main;
  const a = state.doc.lineAt(r.from).number - 1;
  let b = state.doc.lineAt(r.to).number - 1;
  if (b > a && state.doc.lineAt(r.to).from === r.to) b--;
  return [a, b];
}

/// 把新的行写回编辑器：只改变了的行，每行只改变了的那一段（光标、撤销更准）
function applyLines(view: EditorView, old: string[], next: string[], userEvent: string) {
  const doc = view.state.doc;
  const changes: ChangeSpec[] = [];
  for (let i = 0; i < old.length; i++) {
    if (old[i] === next[i]) continue;
    const a = old[i], b = next[i];
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let s = 0;
    while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    const line = doc.line(i + 1);
    changes.push({ from: line.from + p, to: line.to - s, insert: b.slice(p, b.length - s) });
  }
  if (!changes.length) return;
  const cs = view.state.changes(changes);
  // 光标在行首时跟着新加的标记往后移
  view.dispatch({ changes: cs, selection: view.state.selection.map(cs, 1), userEvent, scrollIntoView: true });
}

const docLines = (doc: Text) => doc.toString().split("\n");

/// 工具栏：选中的行切换成 kind 列表
export function toggleListCommand(view: EditorView, kind: ListKind) {
  const lines = docLines(view.state.doc);
  const [a, b] = selectedLines(view.state);
  const next = toggleList(lines, a, b, kind);
  if (next) applyLines(view, lines, next, "input.list");
}

/// Tab / Shift+Tab：选区里有列表项时缩进 / 退回它们，否则返回 false 交给下一个命令
export function indentListCommand(dir: 1 | -1) {
  return (view: EditorView) => {
    if (view.state.readOnly) return false;
    const lines = docLines(view.state.doc);
    const [a, b] = selectedLines(view.state);
    const next = indentList(lines, a, b, dir);
    if (!next) return false;
    // 回车后立刻 Tab 缩进空列表项（含裸标记 `-` / `1.`）：确保标记后带空格，避免继续输入得到 `  -text`
    if (dir > 0 && a === b && /^[ \t]*(?:[-*+]|\d+[.)])$/.test(next[a])) {
      next[a] += " ";
    }
    applyLines(view, lines, next, dir > 0 ? "input.indent" : "delete.dedent");
    return true;
  };
}

/// 一行的列表结构（缩进 + 类型），用来判断这次修改有没有动到列表
const shape = (s: string) => { const p = parseListLine(s); return p ? `${p.indent}:${p.kind}:${p.delim}` : ""; };

/// 回车（续写列表）、删除之后：碰到的有序列表重新编号
function renumberAfter(tr: Transaction) {
  if (!tr.docChanged || !(tr.isUserEvent("delete") || tr.isUserEvent("input") && !tr.isUserEvent("input.type") && !tr.isUserEvent("input.paste"))) return tr;
  if (tr.isUserEvent("input.list") || tr.isUserEvent("input.indent") || tr.isUserEvent("delete.dedent")) return tr;
  const oldDoc = tr.startState.doc, newDoc = tr.newDoc;
  let a = Infinity, b = -1, structural = oldDoc.lines !== newDoc.lines;
  tr.changes.iterChangedRanges((fA, tA, fB, tB) => {
    const la = newDoc.lineAt(fB).number - 1, lb = newDoc.lineAt(tB).number - 1;
    a = Math.min(a, la); b = Math.max(b, lb);
    if (!structural) for (let i = la; i <= lb; i++) {
      if (shape(newDoc.line(i + 1).text) !== shape(oldDoc.line(i + 1).text)) { structural = true; break; }
    }
  });
  if (!structural || b < 0) return tr;
  const lines = docLines(newDoc), before = lines.slice();
  const oldLines = docLines(oldDoc);
  const inverse = tr.changes.invert(oldDoc);
  const startOf = (k: number) => {
    // 这一项改之前就是某组的第一项：保留它原来的编号（「从 5 开始」）；否则从 1 开始
    const pos = inverse.mapPos(newDoc.line(k + 1).from, 1);
    const ok = oldDoc.lineAt(pos);
    if (ok.from !== pos || shape(ok.text) !== shape(lines[k])) return null;
    return groupStart(oldLines, ok.number - 1);
  };
  const changed = renumber(lines, a - 1, b + 1, startOf);
  if (!changed.length) return tr;
  const changes = changed.map((k) => {
    const l = newDoc.line(k + 1);
    const m = /^[ \t]*\d+/.exec(before[k])!, n = /^[ \t]*\d+/.exec(lines[k])!;
    return { from: l.from, to: l.from + m[0].length, insert: n[0] };
  });
  return [tr, { changes, sequential: true }];
}

const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

/// 确保续写出来的新列表标记末尾带有空格，且光标位于空格之后（例如 `- `）
function ensureTrailingListSpace(tr: Transaction): Transaction {
  const sel = tr.state.selection.main;
  if (!sel.empty) return tr;
  const l = tr.state.doc.lineAt(sel.head);
  if (sel.head !== l.to || !/^[ \t]*(?:[-*+]|\d+[.)])$/.test(l.text)) return tr;
  const space = tr.state.changes({ from: l.to, insert: " " });
  return tr.startState.update({
    changes: tr.changes.compose(space),
    selection: { anchor: l.to + 1 },
    scrollIntoView: true,
    userEvent: "input",
  });
}

/// 回车续写列表。光标在 [[双链]] 中间（不含两端）时先挪到链接后面：双链不能跨行，回车只会把它拆坏
/// （点行尾的链接时原文展开、折行，手机上光标常落在折行处）
export const enterContinueList: StateCommand = (target) => {
  const sel = target.state.selection.main;
  if (sel.empty) {
    const line = target.state.doc.lineAt(sel.head);
    for (const m of line.text.matchAll(/!?\[\[[^\[\]\n]+?\]\]/g)) {
      const a = line.from + (m.index ?? 0), b = a + m[0].length;
      if (sel.head > a && sel.head < b) {
        const state = target.state.update({ selection: { anchor: b } }).state;
        const send = (spec: TransactionSpec) => target.dispatch(target.state.update({ ...spec, scrollIntoView: true, userEvent: "input" }));
        if (!continueMarkup({ state, dispatch: (tr) => { const fixed = ensureTrailingListSpace(tr); send({ changes: fixed.changes, selection: fixed.selection }); } })) {
          send({ changes: { from: b, insert: "\n" }, selection: { anchor: b + 1 } });
        }
        return true;
      }
    }
    // 裸空列表标记（如 `-` 或 `  -`）回车时退回一级或退出列表
    if (!target.state.readOnly && sel.head === line.to && /^[ \t]*(?:[-*+]|\d+[.)])$/.test(line.text)) {
      const lines = docLines(target.state.doc);
      const idx = line.number - 1;
      const p = parseListLine(line.text);
      if (p && p.indent > 0) {
        const next = indentList(lines, idx, idx, -1);
        if (next) {
          const ins = next[idx] + " ";
          target.dispatch(target.state.update({
            changes: { from: line.from, to: line.to, insert: ins },
            selection: { anchor: line.from + ins.length },
            scrollIntoView: true,
            userEvent: "delete",
          }));
          return true;
        }
      }
      target.dispatch(target.state.update({
        changes: { from: line.from, to: line.to, insert: "" },
        selection: { anchor: line.from },
        scrollIntoView: true,
        userEvent: "delete",
      }));
      return true;
    }
  }
  return continueMarkup({ state: target.state, dispatch: (tr) => target.dispatch(ensureTrailingListSpace(tr)) });
};

export function listExtensions(): Extension {
  return [
    EditorState.transactionFilter.of(renumberAfter),
    // 比默认的 indentWithTab 先处理；不在列表里时返回 false，照旧缩进
    Prec.high(keymap.of([
      { key: "Tab", run: indentListCommand(1), shift: indentListCommand(-1) },
    ])),
    // 回车续写列表（同样的符号、同一级，编号 +1，待办变成未完成）；空项回车：嵌套的退回一级，顶层的结束列表。
    // nonTightLists: false：第二项是空项时也直接退回 / 结束（默认会插一个空行把列表变成松散列表）
    Prec.highest(keymap.of([{ key: "Enter", run: enterContinueList }])),
  ];
}
