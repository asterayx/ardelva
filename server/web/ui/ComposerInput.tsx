import { useLayoutEffect, useRef, type ClipboardEventHandler, type RefObject } from "react";
import { ArrowUp } from "lucide-react";
import { t } from "../lib/i18n";

// Shared by personal chat and enterprise search. Each host owns its context and send path.
export function ComposerInput({ inputRef, value, onChange, onSubmit, placeholder, label, disabled, maxLength, onPaste }: {
  inputRef?: RefObject<HTMLTextAreaElement | null>;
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
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 240) + "px";
  }, [ta, value]);

  return <textarea
    ref={ta} rows={1} aria-label={label ?? placeholder} placeholder={placeholder}
    value={value} disabled={disabled} maxLength={maxLength} onPaste={onPaste}
    onChange={e => onChange(e.target.value)}
    onCompositionStart={() => (composing.current = true)}
    onCompositionEnd={() => (composing.current = false)}
    onKeyDown={e => {
      if (e.key === "Enter" && !e.shiftKey && !composing.current && !e.nativeEvent.isComposing) {
        e.preventDefault();
        onSubmit();
      }
    }}
  />;
}

export function ComposerSend({ onSend, disabled }: { onSend: () => void; disabled: boolean }) {
  return <button type="button" className="circle primary" onClick={onSend} disabled={disabled}
    aria-label={t("发送")} title={t("发送（Enter）")}><ArrowUp size={18} /></button>;
}
