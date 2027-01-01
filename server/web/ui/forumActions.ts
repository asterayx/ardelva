import { useLayoutEffect, useRef, useState } from "react";
import { APIError } from "../lib/api";
import { t } from "../lib/i18n";
import type { ForumAPI, ForumSettings, ForumBoard } from "../lib/forum";
import { errorText } from "./common";

// A completed write can outlive its origin page. Only that page may consume
// the response or navigate, even if its replacement has the same topic ID.
export function useAction(checkAccess: () => void) {
  const live = useRef(true);
  const pending = useRef(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const run = async <T,>(write: () => Promise<T>, saved: (result: T) => void) => {
    if (!live.current || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await write();
      if (live.current) saved(result);
    } catch (e) {
      if (!live.current) return;
      setError(t(errorText(e)));
      if (e instanceof APIError && [403,404].includes(e.status)) checkAccess();
    } finally {
      pending.current = false;
      if (live.current) setBusy(false);
    }
  };
  return {busy, error, run};
}

export type Scope = { api:ForumAPI; settings:ForumSettings; checkAccess:()=>void };

export function boardName(board: ForumBoard) {
  return board.id.startsWith("b-") ? board.name : t(board.name);
}
