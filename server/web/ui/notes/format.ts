// 编辑器的格式命令（只依赖 EditorState，不碰 DOM，单元测试见 test/note-format.test.ts）：
// - 标题：选中的每一行设成 N 级标题（已经是同一级时变回正文），原来的标题、列表、待办标记换掉
// - 加粗 / 斜体 / 删除线 / 高亮 / 行内代码：有选区时包起来，已经包着（标记在选区外面或选区里面）时去掉
// - 链接：[文字](地址)，光标放到要填的地方
import { EditorSelection, type EditorState, type TransactionSpec } from "@codemirror/state";

const HEADING = /^( {0,3})(#{1,6})(?:[ \t]+|$)/;
/// 列表 / 待办 / 引用的行首（换成标题时去掉；引用只去掉一层）
const LIST_LEAD = /^\s*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX\-/>]\][ \t]+)?/;

/// 这一行是几级标题（0 = 不是标题）
export function headingLevel(line: string): number {
  return HEADING.exec(line)?.[2].length ?? 0;
}

/// 选中的每一行设成 level 级标题；level = 0 或所有行已经是这一级时变回正文
export function headingSpec(state: EditorState, level: number): TransactionSpec {
  const lines = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number, b = state.doc.lineAt(r.to).number;
    for (let i = a; i <= b; i++) lines.add(i);
  }
  const nums = [...lines].sort((x, y) => x - y);
  // 多行时跳过空行（不把空行变成「## 」）
  const targets = nums.length > 1 ? nums.filter((n) => state.doc.line(n).text.trim()) : nums;
  const all = targets.length > 0 && targets.every((n) => headingLevel(state.doc.line(n).text) === level);
  const next = all ? 0 : level;
  const changes = targets.map((n) => {
    const l = state.doc.line(n);
    const h = HEADING.exec(l.text);
    const lead = h ? h[0].length : LIST_LEAD.exec(l.text)?.[0].length ?? /^\s*/.exec(l.text)![0].length;
    return { from: l.from, to: l.from + lead, insert: next ? "#".repeat(next) + " " : "" };
  });
  return { changes, userEvent: "input.format" };
}

/// 从 pos 往左 / 往右连着有几个 ch
function runLeft(s: string, pos: number, ch: string) { let n = 0; while (pos - n - 1 >= 0 && s[pos - n - 1] === ch) n++; return n; }
function runRight(s: string, pos: number, ch: string) { let n = 0; while (pos + n < s.length && s[pos + n] === ch) n++; return n; }

/// 一串 ch（长度 n）里是不是包着 mark：* 要奇数个（* 或 ***），** 要 2 或 3 个，其他至少 mark 那么长
function hasMark(mark: string, n: number): boolean {
  if (mark === "*" || mark === "_") return n % 2 === 1;
  if (mark === "**" || mark === "__") return n === 2 || n === 3;
  return n >= mark.length;
}

/// 加粗、斜体等成对的标记：有就去掉，没有就加上（每个选区分别处理）
export function toggleMarkSpec(state: EditorState, mark: string): TransactionSpec {
  const ch = mark[0];
  const len = mark.length;
  return {
    ...state.changeByRange((r) => {
      const line = state.doc.lineAt(r.from);
      const text = line.text;
      const a = r.from - line.from, b = r.to - line.from;
      // 只处理一行之内的选区；跨行的照旧包起来
      if (r.to <= line.to) {
        // 标记在选区外面：**|文字|**
        const L = runLeft(text, a, ch), R = runRight(text, b, ch);
        if (hasMark(mark, L) && hasMark(mark, R) && (a !== b || L === R)) {
          return {
            changes: [{ from: r.from - len, to: r.from }, { from: r.to, to: r.to + len }],
            range: EditorSelection.range(r.from - len, r.to - len),
          };
        }
        // 标记在选区里面：|**文字**|
        const sel = text.slice(a, b);
        if (sel.length > 2 * len) {
          const sl = runRight(sel, 0, ch), sr = runLeft(sel, sel.length, ch);
          if (hasMark(mark, sl) && hasMark(mark, sr) && sl + sr < sel.length) {
            return {
              changes: [{ from: r.from, to: r.from + len }, { from: r.to - len, to: r.to }],
              range: EditorSelection.range(r.from, r.to - 2 * len),
            };
          }
        }
      }
      return {
        changes: [{ from: r.from, insert: mark }, { from: r.to, insert: mark }],
        range: EditorSelection.range(r.from + len, r.to + len),
      };
    }),
    userEvent: "input.format",
  };
}

/// 插入链接：选中的是网址 →「[](网址)」光标在方括号里；选中文字 →「[文字]()」光标在圆括号里
export function linkSpec(state: EditorState): TransactionSpec {
  const r = state.selection.main;
  const text = state.sliceDoc(r.from, r.to);
  if (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(text.trim())) {
    return { changes: { from: r.from, to: r.to, insert: `[](${text.trim()})` }, selection: { anchor: r.from + 1 }, userEvent: "input.format" };
  }
  const insert = `[${text}]()`;
  return { changes: { from: r.from, to: r.to, insert }, selection: { anchor: r.from + insert.length - 1 }, userEvent: "input.format" };
}

/// 把 [from, to)（「/命令」那几个字）换成一个独立的块：这一行没别的字就占这一行，否则放到这一行下面；
/// 前一行有字时空一行（表格、分隔线前面没有空行会被当成别的东西）。cursor 是光标在块里的位置
export function blockSpec(state: EditorState, from: number, to: number, block: string, cursor = block.length): TransactionSpec {
  const line = state.doc.lineAt(from);
  const rest = state.sliceDoc(line.from, from) + state.sliceDoc(to, line.to);
  if (!rest.trim()) {
    const prev = line.number > 1 ? state.doc.line(line.number - 1).text : "";
    const pre = prev.trim() ? "\n" : "";
    const nextLine = line.number < state.doc.lines ? state.doc.line(line.number + 1).text : null;
    // 后一行有字时也空一行（块自己以换行结尾的就不用再加）
    const post = nextLine !== null && nextLine.trim() && !block.endsWith("\n") ? "\n" : "";
    return {
      changes: { from: line.from, to: line.to, insert: pre + block + post },
      selection: { anchor: line.from + pre.length + cursor },
      scrollIntoView: true, userEvent: "input.block",
    };
  }
  // 这一行还有别的字：去掉「/命令」，块放到这一行后面
  const removed = to - from;
  const at = line.to;
  return {
    changes: [{ from, to }, { from: at, insert: "\n\n" + block }],
    selection: { anchor: at - removed + 2 + cursor },
    scrollIntoView: true, userEvent: "input.block",
  };
}
