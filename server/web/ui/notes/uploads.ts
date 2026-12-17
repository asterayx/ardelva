// 粘贴、拖进来的文件：上传期间在插入的位置显示「正在上传 xxx…」占位（不写进笔记原文），
// 上传完在占位所在的位置（期间别处的修改都会映射过去）插入 ![[文件名]]，失败时去掉占位。
// 占位在光标前面：上传期间接着打的字留在后面，图片仍在粘贴的地方。
import { StateEffect, StateField, type EditorState } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { imageType } from "../../lib/teamImage";
import { t } from "../../lib/i18n";
import { floatTip } from "../../lib/pdfExports";
import { errorText } from "../common";

const addUpload = StateEffect.define<{ id: number; pos: number; name: string }>({ map: (v, m) => ({ ...v, pos: m.mapPos(v.pos) }) });
const doneUpload = StateEffect.define<number>();

class UploadWidget extends WidgetType {
  constructor(readonly id: number, readonly name: string) { super(); }
  eq(o: UploadWidget) { return o.id === this.id; }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-uploading";
    s.textContent = t("正在上传「{name}」…", { name: this.name });
    return s;
  }
}

export const uploadField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, tr) {
    v = v.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(addUpload)) v = v.update({ add: [Decoration.widget({ widget: new UploadWidget(e.value.id, e.value.name), side: -1, id: e.value.id }).range(e.value.pos)], sort: true });
      else if (e.is(doneUpload)) v = v.update({ filter: (_a, _b, d) => d.spec.id !== e.value });
    }
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

function uploadPos(state: EditorState, id: number): number | null {
  let pos: number | null = null;
  state.field(uploadField).between(0, state.doc.length, (from, _to, d) => { if (d.spec.id === id) { pos = from; return false; } });
  return pos;
}

let seq = 0;

/// 还没传完的文件数。传到一半刷新或关掉页面，没传完的就丢了：这时先让浏览器问一声
let pending = 0;
const warnUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
function track(n: number) {
  const before = pending;
  pending += n;
  if (!before && pending) window.addEventListener("beforeunload", warnUnload);
  if (before && !pending) window.removeEventListener("beforeunload", warnUnload);
}

/// 上传 files，依次插入到当前光标处；upload 返回附件名（失败时返回 null 并自己提示，或者抛出异常由 onError 提示）
export function uploadFiles(view: EditorView, files: File[], upload: (f: File) => Promise<string | null>, onError: (msg: string) => void, append = false) {
  const at = append ? view.state.doc.length : view.state.selection.main.head;
  const jobs = files.map((f) => ({ id: ++seq, file: f, name: f.name || t("图片") }));
  view.dispatch({ effects: jobs.map((j) => addUpload.of({ id: j.id, pos: at, name: j.name })) });
  track(jobs.length);
  void (async () => {
    for (const j of jobs) {
      // upload 返回 null：失败原因它自己报过了；抛出异常：在这里报
      let name: string | null = null, failed: string | null = null;
      try { name = await upload(j.file); } catch (e) { failed = t("上传「{name}」失败：{error}", { name: j.name, error: errorText(e) }); } finally { track(-1); }
      if (!view.dom.isConnected) {
        // 传完时那篇笔记已经不在屏幕上（切到了别的笔记）：文件已经存进知识库，没法再插进正文，说明怎么引用，不能悄悄丢掉
        if (name) floatTip(t("「{name}」传完了，但那篇笔记已经关掉，没有插进正文。在笔记里输入 [[{name}]] 就能引用它", { name }));
        else if (failed) floatTip(failed, undefined, true);
        continue;
      }
      const pos = uploadPos(view.state, j.id);
      if (pos === null) continue;
      if (!name) {
        view.dispatch({ effects: doneUpload.of(j.id) });
        if (failed) onError(failed);
        continue;
      }
      const prefix = append && pos && view.state.sliceDoc(pos-1,pos) !== "\n" ? "\n" : "";
      const image = j.file.type.startsWith("image/") || imageType(name);
      const insert = prefix + `${image ? "!" : ""}[[${name}]]\n`;
      // 同一处还在上传的（一次粘贴多个文件）挪到这一个后面，保持原来的顺序
      const rest = jobs.filter((x) => x.id > j.id && uploadPos(view.state, x.id) === pos);
      // 光标还停在占位后面（没有接着打字）时，放到插入的内容后面
      const sel = view.state.selection.main;
      const follow = sel.empty && sel.head === pos;
      view.dispatch({
        changes: { from: pos, insert },
        ...(follow ? { selection: { anchor: pos + insert.length } } : {}),
        effects: [doneUpload.of(j.id), ...rest.flatMap((x) => [doneUpload.of(x.id), addUpload.of({ id: x.id, pos: pos + insert.length, name: x.name })])],
        userEvent: "input.paste",
      });
    }
  })();
}
