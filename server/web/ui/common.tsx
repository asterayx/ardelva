import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { API } from "../lib/api";
import { locale, t } from "../lib/i18n";

export function Modal({ title, children, onClose, actions }: { title: string; children: ReactNode; onClose: () => void; actions?: ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return createPortal(
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <h3>{title}</h3>
        {children}
        {actions && <div className="modal-actions">{actions}</div>}
      </div>
    </div>,
    document.body,
  );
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

const blobCache = new Map<string, Promise<string>>();

/// 需要令牌才能下载的图片
/// 存储里的类型不对（例如 application/octet-stream）时按扩展名补上，否则 <img> 不显示 SVG
const IMAGE_TYPES: Record<string, string> = { svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" };
function withImageType(b: Blob, key: string): Blob {
  const t = IMAGE_TYPES[key.split(".").pop()?.toLowerCase() ?? ""];
  return t && b.type !== t ? new Blob([b], { type: t }) : b;
}

export function AuthImage({ k, className, alt, onClick }: { k: string; className?: string; alt?: string; onClick?: (url: string) => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (!blobCache.has(k)) blobCache.set(k, API.blob(k).then((b) => URL.createObjectURL(withImageType(b, k))));
    blobCache.get(k)!.then((u) => live && setUrl(u)).catch(() => blobCache.delete(k));
    return () => { live = false; };
  }, [k]);
  return url
    ? <img src={url} className={className} alt={alt ?? ""} onClick={() => onClick?.(url)} />
    : <div className={className} />;
}

export function Lightbox({ url, onClose }: { url: string; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return createPortal(<div className="lightbox" onClick={onClose}><img src={url} alt="" /></div>, document.body);
}

export function Toggle({ checked, onChange, disabled }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="switch">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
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

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
