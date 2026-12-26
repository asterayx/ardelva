import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Star } from "lucide-react";
import type { PublicFormField, PublicFormView } from "../lib/tables";
import { t } from "../lib/i18n";

function newFormRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function PublicTableForm() {
  const [key] = useState(() => location.hash.replace(/^#/, "").trim());
  const [form, setForm] = useState<PublicFormView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submittedMsg, setSubmittedMsg] = useState<string | null>(null);
  const requestIdRef = useRef<string>(newFormRequestId());

  useEffect(() => {
    if (!key) {
      setError(t("表单链接无效"));
      setLoading(false);
      return;
    }
    let alive = true;
    fetch("/api/form/read", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({})) as PublicFormView & { error?: string };
        if (!res.ok) throw new Error(data.error || t("表单不存在或已关闭"));
        if (alive) {
          setForm(data);
          document.title = `${data.title} · Ardelva`;
        }
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [key]);

  const setField = (id: string, val: unknown) => {
    setValues((prev) => ({ ...prev, [id]: val }));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form || submitting) return;
    for (const f of form.fields) {
      if (!f.required) continue;
      const v = values[f.id];
      const empty =
        v === undefined ||
        v === null ||
        (typeof v === "string" && v.trim() === "") ||
        (Array.isArray(v) && v.length === 0) ||
        (f.type === "checkbox" && v === false) ||
        (f.type === "rating" && (v === 0 || v === "0"));
      if (empty) {
        setError(t("请填写必填项「{name}」", { name: f.name }));
        return;
      }
    }
    setSubmitting(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {};
      for (const f of form.fields) {
        const v = values[f.id];
        if (v !== undefined && v !== "") {
          payload[f.id] = f.type === "date" && typeof v === "string" ? v.replace("T", " ") : v;
        }
      }
      const res = await fetch("/api/form/submit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, values: payload, requestId: requestIdRef.current }),
      });
      const data = await res.json().catch(() => ({})) as { ok?: boolean; successMsg?: string; error?: string };
      if (!res.ok) throw new Error(data.error || t("提交失败"));
      setSubmittedMsg(data.successMsg || form.successMsg || t("提交成功，感谢填写！"));
      setValues({});
      requestIdRef.current = newFormRequestId();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="dt-pubform-page">
      <div className="dt-pubform-card">
        {loading && <p className="hint">{t("正在载入表单…")}</p>}
        {!loading && !form && <p className="error-text" role="alert">{error || t("表单不存在或已关闭")}</p>}
        {!loading && form && submittedMsg && (
          <div className="dt-pubform-done">
            <CheckCircle2 size={32} />
            <h1>{form.title}</h1>
            <p>{submittedMsg}</p>
            <button type="button" className="btn" onClick={() => { requestIdRef.current = newFormRequestId(); setSubmittedMsg(null); }}>{t("再填一份")}</button>
          </div>
        )}
        {!loading && form && !submittedMsg && (
          <form className="dt-pubform-body" onSubmit={(e) => void submit(e)}>
            <header className="dt-pubform-head">
              <h1>{form.title}</h1>
              {form.intro && <p className="hint">{form.intro}</p>}
            </header>
            {form.fields.map((f) => (
              <div key={f.id} className="dt-pubform-field">
                <label className="dt-pubform-label" htmlFor={`pf-${f.id}`}>
                  <span>{f.name}{f.required && <span className="dt-req">*</span>}</span>
                  {f.description && <small className="hint">{f.description}</small>}
                </label>
                <PublicFieldInput field={f} value={values[f.id]} onChange={(v) => setField(f.id, v)} />
              </div>
            ))}
            {error && <p className="error-text" role="alert">{error}</p>}
            <div className="dt-pubform-actions">
              <button type="submit" className="btn primary" disabled={submitting}>
                {submitting ? t("正在提交…") : t("提交")}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

function PublicFieldInput({ field, value, onChange }: { field: PublicFormField; value: unknown; onChange: (v: unknown) => void }) {
  const id = `pf-${field.id}`;
  switch (field.type) {
    case "checkbox":
      return (
        <label className="dt-pubform-check">
          <input id={id} type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
          <span>{field.placeholder || t("是")}</span>
        </label>
      );
    case "select":
      return (
        <select id={id} className="select" value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value || null)}>
          <option value="">{field.placeholder || t("请选择…")}</option>
          {(field.choices ?? []).map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
        </select>
      );
    case "multi": {
      const picked = Array.isArray(value) ? value.map(String) : [];
      const toggle = (name: string) => {
        onChange(picked.includes(name) ? picked.filter((x) => x !== name) : [...picked, name]);
      };
      return (
        <div className="dt-pubform-multi">
          {(field.choices ?? []).map((c) => (
            <button
              key={c.name}
              type="button"
              className={`dt-chip c-${c.color}${picked.includes(c.name) ? " dt-chip-sel" : ""}`}
              aria-pressed={picked.includes(c.name)}
              onClick={() => toggle(c.name)}
            >
              {c.name}
            </button>
          ))}
        </div>
      );
    }
    case "rating": {
      const max = field.max ?? 5;
      const cur = typeof value === "number" ? value : 0;
      return (
        <div className="dt-stars">
          {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
            <button key={n} type="button" className={`dt-star-btn${n <= cur ? " on" : ""}`} aria-label={`${n}`} onClick={() => onChange(n === cur ? null : n)}>
              <Star size={18} fill={n <= cur ? "currentColor" : "none"} />
            </button>
          ))}
        </div>
      );
    }
    case "text":
      return (
        <textarea
          id={id}
          className="textarea"
          rows={2}
          placeholder={field.placeholder}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    default: {
      const inputType = field.type === "date"
        ? (field.time ? "datetime-local" : "date")
        : field.type === "url" ? "url"
        : field.type === "email" ? "email"
        : field.type === "phone" ? "tel"
        : field.type === "number" || field.type === "progress" ? "number"
        : "text";
      return (
        <input
          id={id}
          className="input"
          type={inputType}
          min={field.type === "progress" ? 0 : undefined}
          max={field.type === "progress" ? 100 : undefined}
          placeholder={field.placeholder || (field.type === "progress" ? "0–100" : field.type === "url" ? "https://" : undefined)}
          value={value === undefined || value === null ? "" : String(value)}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    }
  }
}
