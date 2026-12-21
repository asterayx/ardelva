// 编辑器回车（「▮」是光标）：光标在 [[双链]] 中间时不拆坏链接（web/ui/notes/listCommands.ts）
// 运行：npx tsx --test test/note-list-enter.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState, type Transaction } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { enterContinueList } from "../web/ui/notes/listCommands";

function enter(src: string) {
  const at = src.indexOf("▮");
  let state = EditorState.create({ doc: src.replace("▮", ""), selection: { anchor: at }, extensions: [markdown()] });
  const ran = enterContinueList({ state, dispatch: (tr: Transaction) => { state = tr.state; } });
  const head = state.selection.main.head;
  return { ran, text: state.doc.sliceString(0, head) + "▮" + state.doc.sliceString(head) };
}

const LINK = "[[会议/转写/2026-12-21 会议 14.56 · 转写#^t000000|00:00]]";

test("光标在列表项里的双链中间（折行处）：新的一项开在链接后面，链接完整", () => {
  const r = enter(`- 目前有两名销售。[[会议/转写/2026-12-21▮ 会议 14.56 · 转写#^t000000|00:00]]\n- 下一条`);
  assert.equal(r.text, `- 目前有两名销售。${LINK}\n- ▮\n- 下一条`);
});

test("光标在普通段落里的双链中间：换行在链接后面", () => {
  const r = enter("看 [[笔记▮ 甲|别名]] 这里");
  assert.equal(r.ran, true);
  assert.equal(r.text, "看 [[笔记 甲|别名]]\n▮ 这里");
});

test("光标在链接两端：照常续写，不挪动", () => {
  assert.equal(enter(`- 甲${LINK}▮`).text, `- 甲${LINK}\n- ▮`);
  assert.equal(enter(`- 甲▮${LINK}`).text, `- 甲\n- ▮${LINK}`);
});

test("不在链接里：和原来一样续写列表", () => {
  assert.equal(enter("- 甲▮乙").text, "- 甲\n- ▮乙");
  assert.equal(enter("1. 甲▮").text, "1. 甲\n2. ▮");
});
