import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { buildParams, hintFor, initialValues, isRange, validateParams, type FormErrors, type FormValues, type ParamProp, type ParamsDescriptor } from "../lib/params.js";

export interface ParamsFormProps {
  /** Accessible name of the field group, e.g. "sim set-load". */
  commandLabel: string;
  descriptor: ParamsDescriptor;
  onSubmit: (params: Record<string, unknown>) => void;
  onCancel: () => void;
  busy?: boolean;
  /** Server refusal text (authoritative); shown in an alert. */
  error?: string;
}

/** Parses the raw JSON box: must be a plain object. */
function parseRaw(text: string): Record<string, unknown> | undefined {
  try { const v: unknown = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined; } catch { return undefined; }
}

/**
 * Form generated from a command's params descriptor. Client checks are for quick feedback only; the daemon validates again and is authoritative.
 * "Advanced: raw JSON" is a collapsed fallback; once edited it replaces the form values.
 */
export function ParamsForm({ commandLabel, descriptor: d, onSubmit, onCancel, busy, error }: ParamsFormProps) {
  const uid = useId();
  const root = useRef<HTMLFormElement>(null);
  const [values, setValues] = useState<FormValues>(() => initialValues(d));
  const [errors, setErrors] = useState<FormErrors>({});
  const [raw, setRaw] = useState("{}"); const [rawDirty, setRawDirty] = useState(false); const [rawError, setRawError] = useState(false);
  const rawOnly = !d.supported;
  const ids = (k: string) => ({ field: `${uid}-f-${k}`, hint: `${uid}-h-${k}`, err: `${uid}-e-${k}` });

  useEffect(() => { root.current?.querySelector<HTMLElement>("input,select,textarea")?.focus(); }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (rawDirty || rawOnly) {
      const p = parseRaw(raw);
      if (!p) { setRawError(true); root.current?.querySelector<HTMLElement>(`#${CSS.escape(`${uid}-raw`)}`)?.focus(); return; }
      setRawError(false); onSubmit(p); return;
    }
    const errs = validateParams(d, values);
    setErrors(errs);
    const bad = Object.keys(d.properties).find((k) => errs[k]);
    if (bad) { root.current?.querySelector<HTMLElement>(`#${CSS.escape(ids(bad).field)}`)?.focus(); return; }
    onSubmit(buildParams(d, values));
  };

  const set = (k: string, v: string) => { setValues((s) => ({ ...s, [k]: v })); if (errors[k]) setErrors((s) => { const n = { ...s }; delete n[k]; return n; }); };

  const control = (k: string, p: ParamProp) => {
    const required = d.required.includes(k); const i = ids(k); const bad = !!errors[k];
    const common = { id: i.field, name: k, "aria-describedby": `${i.hint}${bad ? ` ${i.err}` : ""}`, "aria-invalid": bad || undefined, "aria-required": required || undefined, value: values[k] ?? "" } as const;
    if (p.enum) return (
      <select {...common} onChange={(e) => set(k, e.target.value)}>
        <option value="">{required ? "Choose…" : "Not set"}</option>
        {p.enum.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
      </select>
    );
    if (p.type === "boolean") return (
      <select {...common} onChange={(e) => set(k, e.target.value)}>
        <option value="">{required ? "Choose…" : "Not set"}</option><option value="true">true</option><option value="false">false</option>
      </select>
    );
    if (p.type === "integer" || p.type === "number") {
      const step = p.type === "integer" ? 1 : "any";
      if (isRange(p, required)) return (
        <span className="pform__range">
          <input {...common} type="range" min={p.minimum} max={p.maximum} step={step} onChange={(e) => set(k, e.target.value)} />
          <output htmlFor={i.field} className="pform__value">{values[k]}</output>
        </span>
      );
      return <input {...common} type="number" inputMode="decimal" min={p.minimum} max={p.maximum} step={step} onChange={(e) => set(k, e.target.value)} />;
    }
    return <input {...common} type="text" spellCheck={false} autoComplete="off" maxLength={p.maxLength ? Math.min(p.maxLength, 400) : 400} onChange={(e) => set(k, e.target.value)} />;
  };

  return (
    <form ref={root} className="pform" onSubmit={submit} noValidate>
      <fieldset className="pform__set">
        <legend>{commandLabel}</legend>
        {!rawOnly ? Object.entries(d.properties).map(([k, p]) => {
          const i = ids(k);
          return (
            <div key={k} className="pform__row">
              <label htmlFor={i.field}>{k}</label>
              {control(k, p)}
              <span id={i.hint} className="pform__hint muted">{hintFor(p, d.required.includes(k))}</span>
              {errors[k] ? <span id={i.err} className="pform__err">{errors[k]}</span> : null}
            </div>
          );
        }) : null}
        {!rawOnly && Object.keys(d.properties).length === 0 ? <p className="muted">This command takes no parameters.</p> : null}
        {!rawOnly && d.hasRules ? <p className="muted">Some combinations are checked only by the daemon.</p> : null}
        {rawOnly ? <p className="muted">This command's parameters are too complex for a form. The server validates what you send.</p> : null}
      </fieldset>
      <details className="pform__adv" open={rawOnly || undefined}>
        <summary>Advanced: raw JSON</summary>
        <label htmlFor={`${uid}-raw`}>Raw JSON</label>
        <textarea id={`${uid}-raw`} rows={4} spellCheck={false} value={raw} aria-invalid={rawError || undefined} aria-describedby={`${uid}-rawh${rawError ? ` ${uid}-rawe` : ""}`}
          onChange={(e) => { setRaw(e.target.value); setRawDirty(true); setRawError(false); }} />
        <span id={`${uid}-rawh`} className="pform__hint muted">{rawOnly ? "Sent as typed." : "Once edited, this replaces the form values."}</span>
        {rawError ? <span id={`${uid}-rawe`} className="pform__err">Enter a JSON object, for example {"{}"}.</span> : null}
      </details>
      {error ? <p role="alert" className="cmdmodal__error">{error}</p> : null}
      <div className="cmdmodal__actions">
        <button type="button" className="cmdbtn cmdbtn--cancel" onClick={onCancel}>Cancel</button>
        <button type="submit" className="cmdbtn cmdbtn--confirm" disabled={busy}>{busy ? "Proposing…" : "Propose"}</button>
      </div>
    </form>
  );
}
