import { useLayoutEffect, useRef, type ClipboardEventHandler, type RefObject } from "react";
import { ArrowUp } from "lucide-react";
import { t } from "../lib/i18n";

function fitDraft(el: HTMLTextAreaElement) {
  el.style.height = "";
  el.style.height = Math.min(el.scrollHeight, 240) + "px";
}

// Shared by personal chat and enterprise search. Each host owns its context and send path.
export function ComposerInput({ inputRef, editing, onEditing, value, onChange, onSubmit, placeholder, label, disabled, maxLength, onPaste }: {
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  editing: boolean;
  onEditing: (editing: boolean) => void;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder: string;
  label?: string;
  disabled?: boolean;
  maxLength?: number;
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>;
}) {
  const local = useRef<HTMLTextAreaElement>(null);
  const ta = inputRef ?? local;
  const composing = useRef(false);
  useLayoutEffect(() => {
    const el = ta.current!;
    if (editing) fitDraft(el);
    else el.style.height = "";
  }, [ta, value, editing]);

  // 横竖屏切换或调整侧栏宽度时，草稿没变，换行位置也会变。
  useLayoutEffect(() => {
    if (!editing) return;
    const el = ta.current!;
    let width = el.clientWidth;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (width === el.clientWidth) return;
      width = el.clientWidth;
      // 在下一帧调整高度，避免在同一轮 ResizeObserver 中再次改变观测尺寸。
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => fitDraft(el));
    });
    observer.observe(el);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [ta, editing]);

  return <div className="composer-field">
    {!editing && <span aria-hidden="true" className={value.trim() ? "draft-summary" : "draft-summary muted"}>{value.trim() || placeholder}</span>}
    <textarea
      ref={ta} rows={1} aria-label={label ?? placeholder} placeholder={placeholder}
      value={value} disabled={disabled} maxLength={maxLength} onPaste={onPaste}
      onFocus={() => onEditing(true)}
      onClick={() => onEditing(true)}
      onBlur={() => onEditing(false)}
      onChange={e => { onEditing(true); onChange(e.target.value); }}
      onCompositionStart={() => { composing.current = true; onEditing(true); }}
      onCompositionEnd={() => (composing.current = false)}
      onKeyDown={e => {
        if (!editing && /^(Arrow|Home|End)/.test(e.key)) onEditing(true);
        const coarse = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
        if (e.key === "Enter" && !e.shiftKey && !coarse && !composing.current && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          onSubmit();
        }
      }}
    />
  </div>;
}

export function ComposerSend({ onSend, disabled }: { onSend: () => void; disabled: boolean }) {
  return <button type="button" className="circle primary" onClick={onSend} disabled={disabled}
    aria-label={t("发送")} title={t("发送（Enter）")}><ArrowUp size={18} /></button>;
}
