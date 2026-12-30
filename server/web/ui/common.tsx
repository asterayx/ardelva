import {X} from "lucide-react";
import { BlobCache } from "../lib/blobCache";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { create } from "zustand";
import { createPortal } from "react-dom";
import { API } from "../lib/api";
import { locale, t } from "../lib/i18n";

// Esc 只关最上面的一层（弹框里再开弹框、全屏预览时，不会一次全关掉）
const escStack: { current: () => void }[] = [];
let escListening = false;
function onEscKey(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.isComposing || e.defaultPrevented || !escStack.length) return;
  e.preventDefault();
  e.stopPropagation();
  escStack[escStack.length - 1].current();
}

/// 供 Android 返回手势调用：若有打开的弹窗 / 菜单 / 抽屉则关闭最顶层并返回 true
export function dismissTopEscape(): boolean {
  if (!escStack.length) return false;
  escStack[escStack.length - 1].current();
  return true;
}

/// 这一层打开期间按 Esc 调用 onClose；只有最上面一层会收到
export function useEscape(onClose: () => void, active = true) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!active) return;
    const entry = { get current() { return ref.current; } };
    escStack.push(entry);
    if (!escListening) { window.addEventListener("keydown", onEscKey); escListening = true; }
    return () => {
      const i = escStack.lastIndexOf(entry);
      if (i >= 0) escStack.splice(i, 1);
    };
  }, [active]);
}

const FOCUSABLE = "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

/// 对话框：打开时把焦点移进来，Tab 不跑到后面的页面，关掉后焦点回到原来的地方
export function useFocusTrap(ref: { current: HTMLElement | null }, active = true) {
  useEffect(() => {
    if (!active) return;
    const box = ref.current;
    if (!box) return;
    const before = document.activeElement as HTMLElement | null;
    if (!box.contains(document.activeElement)) {
      const first = box.querySelector<HTMLElement>("[autofocus]") ?? box.querySelector<HTMLElement>(FOCUSABLE);
      (first ?? box).focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    box.addEventListener("keydown", onKey);
    return () => {
      box.removeEventListener("keydown", onKey);
      if (before && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [ref, active]);
}

export function Modal({ title, children, onClose, actions, protect = false, closeButton }: { closeButton?: boolean; protect?: boolean; title: string; children: ReactNode; onClose: () => void; actions?: ReactNode }) {
  const dirty = useRef(false);
  const asking = useRef(false);
  const dismiss = async () => {
    if (asking.current) return;
    if (protect && dirty.current) {
      asking.current = true;
      const ok = await askConfirm(t("放弃未保存的修改？"), { confirm: t("放弃"), danger: true });
      asking.current = false;
      if (!ok) return;
    }
    onClose();
  };
  useEscape(dismiss);
  const box = useRef<HTMLDivElement>(null);
  useFocusTrap(box);
  return createPortal(
    <div className="modal-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) void dismiss(); }}>
      <div className="modal" onInputCapture={() => { dirty.current = true; }} role="dialog" aria-modal="true" aria-label={title} ref={box} tabIndex={-1}>
        {closeButton ? <div style={{display:"flex",alignItems:"center",gap:8}}>
          <h3 style={{flex:1,minWidth:0,overflow:"hidden",whiteSpace:"nowrap",textOverflow:"ellipsis"}}>{title}</h3>
          <button type="button" className="icon-btn" aria-label={t("关闭")} onClick={()=>void dismiss()}><X size={18}/></button>
        </div> : <h3>{title}</h3>}
        {children}
        {actions && <div className="modal-actions">{actions}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** 受控表单用同一个关闭入口处理取消、遮罩与 Escape。 */
export function useDraftClose(dirty: boolean, busy: boolean, onClose: () => void) {
  const asking = useRef(false);
  return async () => {
    if (busy || asking.current) return;
    asking.current = true;
    try {
      if (!dirty || await askConfirm(t("放弃未保存的修改？"), { confirm: t("放弃"), danger: true })) onClose();
    } finally { asking.current = false; }
  };
}

/// 确认框：返回一个 open(options) 函数和要渲染的节点
export function useConfirm() {
  const [state, setState] = useState<{ title: string; body?: ReactNode; confirm: string; danger?: boolean; resolve: (ok: boolean) => void } | null>(null);
  const ask = (title: string, opts: { body?: ReactNode; confirm?: string; danger?: boolean } = {}) =>
    new Promise<boolean>((resolve) => setState({ title, body: opts.body, confirm: opts.confirm ?? t("确定"), danger: opts.danger, resolve }));
  const close = (ok: boolean) => { state?.resolve(ok); setState(null); };
  const node = state && (
    <Modal title={state.title} onClose={() => close(false)} actions={<>
      <button className="btn ghost" onClick={() => close(false)}>{t("取消")}</button>
      <button className={`btn ${state.danger ? "danger" : "primary"}`} autoFocus onClick={() => close(true)}>{state.confirm}</button>
    </>}>
      {state.body && <div className="hint" style={{ fontSize: 14 }}>{state.body}</div>}
    </Modal>
  );
  return { ask, node };
}

/// 哪里都能用的确认框（事件处理、普通函数里）：代替浏览器自带的 confirm()，样子和其他对话框一致。
/// 页面上没有挂 <ConfirmHost />（打印页、App 内置网页）时退回浏览器自带的
type Ask = { title: string; body?: ReactNode; confirm: string; danger?: boolean; resolve: (ok: boolean) => void };
let pushAsk: ((a: Ask) => void) | null = null;
export function askConfirm(title: string, opts: { body?: ReactNode; confirm?: string; danger?: boolean } = {}): Promise<boolean> {
  if (!pushAsk) return Promise.resolve(window.confirm(title));
  return new Promise<boolean>((resolve) => pushAsk!({ title, body: opts.body, confirm: opts.confirm ?? t("确定"), danger: opts.danger, resolve }));
}

export function ConfirmHost() {
  const [queue, setQueue] = useState<Ask[]>([]);
  useEffect(() => {
    pushAsk = (a) => setQueue((q) => [...q, a]);
    return () => { pushAsk = null; };
  }, []);
  const cur = queue[0];
  if (!cur) return null;
  const close = (ok: boolean) => { cur.resolve(ok); setQueue((q) => q.slice(1)); };
  return (
    <Modal title={cur.title} onClose={() => close(false)} actions={<>
      <button className="btn ghost" onClick={() => close(false)}>{t("取消")}</button>
      <button className={`btn ${cur.danger ? "danger" : "primary"}`} autoFocus onClick={() => close(true)}>{cur.confirm}</button>
    </>}>
      {cur.body && <div className="hint" style={{ fontSize: 14 }}>{cur.body}</div>}
    </Modal>
  );
}

const blobCache = new BlobCache(200);

/// 需要令牌才能下载的图片
/// 存储里的类型不对（例如 application/octet-stream）时按扩展名补上，否则 <img> 不显示 SVG
const IMAGE_TYPES: Record<string, string> = { svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" };
function withImageType(b: Blob, key: string): Blob {
  const t = IMAGE_TYPES[key.split(".").pop()?.toLowerCase() ?? ""];
  return t && b.type !== t ? new Blob([b], { type: t }) : b;
}

export function AuthImage({ k, className, alt, onClick }: { k: string; className?: string; alt?: string; onClick?: (url: string) => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setFailed(false);
    // 这张图显示着的时候缓存不会放掉它（见 BlobCache），卸载、换图时归还
    blobCache.acquire(k, () => API.blob(k).then((b) => URL.createObjectURL(withImageType(b, k)))).then(
      (u) => live && setUrl(u),
      () => live && setFailed(true),
    );
    return () => { live = false; blobCache.release(k); };
  }, [k]);
  if (url) return <img src={url} className={className} alt={alt ?? ""} onClick={() => onClick?.(url)} onError={() => setFailed(true)} />;
  if (failed) return <div className={`${className ?? ""} auth-img-err`.trim()} role="img" aria-label={alt || t("图片加载失败")} title={t("图片加载失败")}>{t("图片加载失败")}</div>;
  return <div className={className} />;
}

export function Lightbox({ url, onClose }: { url: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEscape(onClose);
  useFocusTrap(box);
  return createPortal(
    <div ref={box} className="lightbox" role="dialog" aria-modal="true" aria-label={t("图片预览")} onClick={onClose}>
      <button type="button" className="icon-btn" aria-label={t("关闭")} style={{ position: "fixed", top: 16, right: 16, color: "#fff" }} onClick={onClose}>×</button>
      <img src={url} alt="" />
    </div>,
    document.body,
  );
}

export function Toggle({ checked, onChange, disabled, label }: { label?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="switch">
      <input type="checkbox" aria-label={label} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span />
    </label>
  );
}

/// capsule：一级页面的名字。手机上放在顶栏中间的磨砂胶囊里（和 iOS 一样），页面里的大标题收起；桌面上不显示
export function TopBar({ menu, title, children, bordered, capsule }: { menu: ReactNode; title?: ReactNode; children?: ReactNode; bordered?: boolean; capsule?: string }) {
  return (
    <header className={`topbar ${bordered ? "bordered" : ""} ${capsule ? "has-capsule" : ""}`}>
      {menu}
      <h1>{title}</h1>
      {capsule && <span className="tb-capsule" aria-hidden>{capsule}</span>}
      {children}
    </header>
  );
}

export const formatSize = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

export const formatTime = (ts: number) => {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

export const errorText = (e: unknown) => {
  const message = e instanceof Error ? e.message : String(e);
  return /^(Load failed|Failed to fetch|NetworkError when attempting to fetch resource\.?)$/i.test(message)
    ? t("和服务器的连接中断了") : message;
};

// MARK: 右键菜单

export type MenuItem =
  | { label: string; icon?: (p: { size?: number }) => ReactNode; run: () => void; danger?: boolean; disabled?: boolean; hint?: string }
  | { heading: string }
  | "-";

/// 右键菜单（也可以用按钮打开）：open(鼠标事件或元素, 菜单项)，把 node 渲染出来。Esc、点别处、滚动时关闭
export function useContextMenu() {
  const [state, setState] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!state) return;
    const close = (e: Event) => { if (!(e.target instanceof Node && ref.current?.contains(e.target))) setState(null); };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setState(null); return; }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? []);
      if (!items.length) return;
      e.preventDefault();
      const idx = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = e.key === "Home" ? 0
        : e.key === "End" ? items.length - 1
        : e.key === "ArrowDown" ? (idx + 1) % items.length
        : (idx <= 0 ? items.length - 1 : idx - 1);
      items[next]?.focus();
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", key, true);
    return () => { window.removeEventListener("pointerdown", close, true); window.removeEventListener("scroll", close, true); window.removeEventListener("keydown", key, true); };
  }, [state]);
  // 靠近窗口边缘时往里挪
  useEffect(() => {
    const el = ref.current;
    if (!el || !state) return;
    const r = el.getBoundingClientRect();
    if (r.right > innerWidth - 8) el.style.left = `${Math.max(8, innerWidth - r.width - 8)}px`;
    if (r.bottom > innerHeight - 8) el.style.top = `${Math.max(8, innerHeight - r.height - 8)}px`;
    el.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [state]);
  const open = (at: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void } | HTMLElement, items: MenuItem[]) => {
    let x: number, y: number;
    if (at instanceof HTMLElement) { const r = at.getBoundingClientRect(); x = r.left; y = r.bottom + 4; }
    else { at.preventDefault?.(); at.stopPropagation?.(); x = at.clientX; y = at.clientY; }
    setState({ x, y, items });
  };
  const node = state && createPortal(
    <div className="ctx-menu pop-menu" ref={ref} role="menu" style={{ left: state.x, top: state.y }} onContextMenu={(e) => e.preventDefault()}>
      {state.items.map((it, i) => it === "-" ? <div key={i} className="ctx-sep" />
        : "heading" in it ? <div key={i} className="ctx-head">{it.heading}</div>
        : (
          <button key={i} role="menuitem" className={it.danger ? "danger" : ""} disabled={it.disabled} onClick={() => { setState(null); it.run(); }}>
            {it.icon ? <it.icon size={14} /> : <span className="ctx-noicon" />}<span className="ctx-label">{it.label}</span>{it.hint && <kbd>{it.hint}</kbd>}
          </button>
        ))}
    </div>,
    document.body,
  );
  return { open, close: () => setState(null), node };
}

// MARK: 底部提示（带「撤销」）

const useToasts = create<{ list: { id: number; text: string; undo?: () => void; error?: boolean }[] }>(() => ({ list: [] }));
let toastId = 0;

/// 底部弹一条提示，6 秒后消失；给了 undo 就带「撤销」按钮（也可以按 ⌘Z / Ctrl+Z）
export function toast(text: string, undo?: () => void, opts?: { error?: boolean }) {
  const id = ++toastId;
  useToasts.setState((s) => ({ list: [...s.list.slice(-2), { id, text, undo, error: opts?.error }] }));
  setTimeout(() => useToasts.setState((s) => ({ list: s.list.filter((x) => x.id !== id) })), 6000);
}

export function ToastHost() {
  const list = useToasts((s) => s.list);
  const last = list[list.length - 1];
  useEffect(() => {
    if (!last?.undo) return;
    const k = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") { e.preventDefault(); dismiss(last.id); last.undo!(); }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [last]);
  const dismiss = (id: number) => useToasts.setState((s) => ({ list: s.list.filter((x) => x.id !== id) }));
  if (!list.length) return null;
  return createPortal(
    <div className="toasts" role="status" aria-live="polite">
      {list.map((x) => (
        <div key={x.id} className={x.error ? "toast error" : "toast"} role={x.error ? "alert" : undefined}>
          <span>{x.text}</span>
          {x.undo && <button onClick={() => { dismiss(x.id); x.undo!(); }}>{t("撤销")}</button>}
        </div>
      ))}
    </div>,
    document.body,
  );
}

/// 键盘快捷键只在没有输入框、弹窗获得焦点时生效
export function typingTarget(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || !!el.closest?.(".modal, .cm-editor");
}
