import { useEffect, useRef, useState } from "react";

/// 对话和代码块共用。每次点击重新计时，权限被拒时保留原文供手动选择。
export function useCopyFeedback() {
  const [result, setResult] = useState<"idle" | "copied" | "failed">("idle");
  const timeout = useRef<number | undefined>(undefined);
  const attempt = useRef(0);
  useEffect(() => () => {
    attempt.current++;
    window.clearTimeout(timeout.current);
  }, []);
  const copy = async (text: string, nativeCopy?: (text: string) => void) => {
    const current = ++attempt.current;
    window.clearTimeout(timeout.current);
    let success = false;
    try {
      if (nativeCopy) nativeCopy(text);
      else await navigator.clipboard.writeText(text);
      success = true;
    } catch { /* 浏览器禁止访问剪贴板 */ }
    if (current !== attempt.current) return;
    setResult(success ? "copied" : "failed");
    timeout.current = window.setTimeout(() => setResult("idle"), success ? 1600 : 3500);
  };
  return { result, copy };
}
