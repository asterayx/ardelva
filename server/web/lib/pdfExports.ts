// 后台导出 PDF（服务器 src/notes/pdfexports.ts）：提交后马上返回，服务器生成，状态通过 pdf_export 事件推过来。
// 每篇笔记记最近一次导出；这个页面发起的导出完成或失败时在页面底部提示，带「下载」。
import { create } from "zustand";
import { APIError, api, auth, saveBlob } from "./api";
import { t } from "./i18n";
import { shell } from "./shell";
import type { PdfExport } from "../../src/notes/types";

export type { PdfExport };

interface State {
  byNote: Record<string, PdfExport>;
  set(job: PdfExport | null, noteId?: string): void;
}

/// 这个页面发起的导出（完成时提示）
const mine = new Set<string>();

export const usePdfExports = create<State>((set, get) => ({
  byNote: {},
  set: (job, noteId) => {
    if (!job) {
      if (noteId && get().byNote[noteId]) set((s) => { const byNote = { ...s.byNote }; delete byNote[noteId]; return { byNote }; });
      return;
    }
    const prev = get().byNote[job.noteId];
    // 同一篇更早的任务的事件晚到：不覆盖新的
    if (prev && prev.id !== job.id && prev.created > job.created) return;
    // 同一个任务：已经完成或失败的不再退回「生成中」（生成得快时，结果的推送会比提交的返回先到）
    if (prev && prev.id === job.id && finished(prev) && !finished(job)) return;
    set((s) => ({ byNote: { ...s.byNote, [job.noteId]: job } }));
    notify(job);
  },
}));

const finished = (job: PdfExport) => job.status === "done" || job.status === "error";

/// 这个页面发起的导出完成或失败时提示一次
function notify(job: PdfExport) {
  if (!mine.has(job.id) || !finished(job)) return;
  mine.delete(job.id);
  if (job.status === "done") floatTip(t("「{title}」的 PDF 已生成", { title: job.title }), { label: t("下载"), run: () => void PdfExportsAPI.download(job) });
  else floatTip(t("导出 PDF 失败：{error}", { error: job.error ?? "" }), undefined, true);
}

export const PdfExportsAPI = {
  /// 提交导出；服务器没有沙盒时返回 null（网页退回浏览器打印）。已经失败的（已提示过）返回 status 为 error 的任务
  submit: async (noteId: string, force = false): Promise<PdfExport | null> => {
    try {
      const { job } = await api<{ job: PdfExport }>("POST", "/notes/pdf-export", { id: noteId, ...(force ? { force: true } : {}) });
      if (job.status === "pending" || job.status === "running") mine.add(job.id);
      usePdfExports.getState().set(job);
      // 结果在返回之前已经推过来了：完成的交给调用方直接下载，失败的现在提示
      const now = usePdfExports.getState().byNote[job.noteId];
      if (now?.id !== job.id || !finished(now)) return job;
      if (now.status === "done") mine.delete(now.id); else notify(now);
      return now;
    } catch (e) {
      if (e instanceof APIError && e.status === 503) return null;
      throw e;
    }
  },
  /// 打开笔记时：最近一次导出（断线期间完成的也能看到）
  refresh: async (noteId: string) => {
    const { job } = await api<{ job: PdfExport | null }>("GET", `/notes/pdf-export?id=${encodeURIComponent(noteId)}`).catch(() => ({ job: undefined }));
    if (job !== undefined) usePdfExports.getState().set(job, noteId);
  },
  download: async (job: PdfExport) => {
    const url = `/api/notes/pdf-export/${encodeURIComponent(job.id)}/file`;
    // 浏览器里用 cookie 登录：直接交给浏览器下载，点了马上出现在下载列表里、有进度。
    // 用令牌登录（App 壳、旧版访问令牌）时请求要带头，只能先取回整个文件再保存：先提示，免得以为点了没反应
    if (!auth.token && !shell) {
      const a = document.createElement("a");
      a.href = url;
      a.download = job.name ?? "note.pdf";
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    floatTip(t("正在下载「{name}」…", { name: job.name ?? "PDF" }));
    const h = new Headers();
    auth.headers(h);
    try {
      const res = await fetch(url, { headers: h });
      if (!res.ok) {
        const msg = await res.json().then((b: { error?: string }) => b.error).catch(() => null);
        throw new Error(msg || t("下载失败（{status}）", { status: res.status }));
      }
      saveBlob(await res.blob(), job.name ?? "note.pdf");
    } catch (e) {
      floatTip(e instanceof Error ? e.message : String(e), undefined, true);
      void PdfExportsAPI.refresh(job.noteId);
    }
  },
};

/// 页面底部的临时提示（可带一个按钮）；点一下或 8 秒后消失
export function floatTip(text: string, action?: { label: string; run: () => void }, error = false) {
  const tip = document.createElement("div");
  tip.className = `float-tip${error ? " error" : ""}`;
  tip.setAttribute("role", error ? "alert" : "status");
  const span = document.createElement("span");
  span.textContent = text;
  tip.appendChild(span);
  if (action) {
    const b = document.createElement("button");
    b.className = "float-tip-action";
    b.textContent = action.label;
    b.onclick = (e) => { e.stopPropagation(); tip.remove(); action.run(); };
    tip.appendChild(b);
  }
  tip.onclick = () => tip.remove();
  document.body.appendChild(tip);
  setTimeout(() => tip.remove(), action ? 12_000 : 6000);
}

/// 要等一阵、又没有别的进度可看的事（下载大附件）：半秒还没做完就在页面底部提示，做完撤掉
export async function busyTip<T>(text: string, work: Promise<T>): Promise<T> {
  const tip = document.createElement("div");
  tip.className = "float-tip";
  tip.setAttribute("role", "status");
  tip.textContent = text;
  const timer = setTimeout(() => document.body.appendChild(tip), 500);
  try { return await work; } finally { clearTimeout(timer); tip.remove(); }
}
