import { useMemo, useState } from "react";
import { Check, HelpCircle } from "lucide-react";
import { API, APIError, type PendingCall } from "../lib/api";
import { useStore } from "../lib/store";
import { parseAskUserQuestion, type AskUserQuestionPayload } from "../../src/tools/ask-user-schema";
import { errorText } from "./common";
import { t } from "../lib/i18n";

function parsePayload(raw: string): AskUserQuestionPayload | null {
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object") return null;
    const res = parseAskUserQuestion(obj as Record<string, unknown>);
    return res.ok ? res.payload : null;
  } catch {
    return null;
  }
}

export function QuestionCard({ convId, p, identity }: { convId: string; p: PendingCall; identity: string }) {
  const payload = useMemo(() => parsePayload(p.arguments), [p.arguments]);
  const [selected, setSelected] = useState<string[]>([]);
  const [custom, setCustom] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (opt: string) => {
    if (!payload) return;
    if (payload.multi_select) {
      setSelected((cur) => (cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt]));
    } else {
      setSelected((cur) => (cur[0] === opt ? [] : [opt]));
    }
  };

  const finish = async (text: string, isError: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await API.toolResult(convId, p.callId, text, isError, p.requestId);
      useStore.getState().markHandled(identity);
    } catch (e) {
      if (e instanceof APIError && e.status === 409) {
        useStore.getState().markHandled(identity);
        void API.conversation(convId).then((snap) => {
          const st = useStore.getState();
          st.setRun(convId, snap.run ?? null);
          for (const m of snap.messages) st.upsertMessage(convId, m);
        }).catch(() => undefined);
      }
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const trimmed = custom.trim();
  const canSubmit = !busy && (selected.length > 0 || trimmed.length > 0);

  const submit = () => {
    if (!canSubmit) return;
    const parts: string[] = [];
    if (selected.length) parts.push(`用户选择：${selected.join("、")}`);
    if (trimmed) parts.push(`补充说明：${trimmed}`);
    void finish(parts.join("\n"), false);
  };

  const skip = () => {
    void finish("用户跳过了选择，请基于最合理的默认方案继续或直接说明。", false);
  };

  if (!payload) {
    return (
      <div className="call-card">
        <h4><HelpCircle size={17} strokeWidth={1.75} />{t("向你确认")}</h4>
        <div className="detail">{p.detail || p.arguments}</div>
        {error && <div className="error-text" style={{ marginBottom: 10 }}>{error}</div>}
        <div className="actions">
          <button className="btn" disabled={busy} onClick={skip}>{t("跳过")}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="call-card question-card">
      <h4><HelpCircle size={17} strokeWidth={1.75} />{payload.question}</h4>
      <div className="hint">{payload.multi_select ? t("可多选，也可以补充说明") : t("请选择一项，或补充说明")}</div>
      <div className="question-options" role={payload.multi_select ? "group" : "radiogroup"} aria-label={payload.question}>
        {payload.options.map((opt) => {
          const active = selected.includes(opt);
          return (
            <button
              key={opt}
              type="button"
              className={`question-opt ${active ? "on" : ""}`}
              aria-pressed={active}
              disabled={busy}
              onClick={() => toggle(opt)}
            >
              <span className={`question-mark ${payload.multi_select ? "multi" : "single"}`}>
                {active && <Check size={12} strokeWidth={2.5} />}
              </span>
              <span className="question-opt-text">{opt}</span>
            </button>
          );
        })}
      </div>
      {payload.allow_custom && (
        <input
          type="text"
          className="input question-custom"
          value={custom}
          disabled={busy}
          maxLength={300}
          placeholder={t("其他想法或补充（选填）…")}
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && canSubmit) { e.preventDefault(); submit(); } }}
        />
      )}
      {error && <div className="error-text" style={{ marginBottom: 10 }}>{error}</div>}
      <div className="actions">
        <button className="btn" type="button" disabled={busy} onClick={skip}>{t("跳过")}</button>
        <button className="btn primary" type="button" disabled={!canSubmit} onClick={submit}>{t("提交")}</button>
      </div>
    </div>
  );
}
