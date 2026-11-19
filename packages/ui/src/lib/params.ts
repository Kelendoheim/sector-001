import type { ParamProp, ParamsDescriptor } from "@sector-001/core";
export type { ParamProp, ParamsDescriptor };

/** Form state is always strings (what inputs hold); `buildParams` converts. */
export type FormValues = Record<string, string>;
export type FormErrors = Record<string, string>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)$/;

/** True for a required, fully bounded number: rendered as a range slider (always holds a valid value). */
export const isRange = (p: ParamProp, required: boolean) => required && (p.type === "integer" || p.type === "number") && p.minimum !== undefined && p.maximum !== undefined && !p.enum;

export function initialValues(d: ParamsDescriptor): FormValues {
  const out: FormValues = {};
  for (const [k, p] of Object.entries(d.properties)) out[k] = isRange(p, d.required.includes(k)) ? String(p.minimum) : "";
  return out;
}

/** Client-side mirror of the server's checks, for fast feedback only. Unsupported or rule-bearing schemas are still judged by the server. */
export function validateParams(d: ParamsDescriptor, v: FormValues): FormErrors {
  const errs: FormErrors = {};
  if (!d.supported) return errs;
  for (const [k, p] of Object.entries(d.properties)) {
    const raw = (v[k] ?? "").trim();
    if (raw === "") { if (d.required.includes(k)) errs[k] = "This field is required."; continue; }
    if (p.type === "boolean") { if (raw !== "true" && raw !== "false") errs[k] = "Choose true or false."; continue; }
    if (p.type === "number" || p.type === "integer") {
      if (!NUMERIC.test(raw) || !Number.isFinite(Number(raw))) { errs[k] = "Enter a number."; continue; }
      const n = Number(raw);
      if (p.enum && !p.enum.includes(n)) { errs[k] = `Choose one of: ${p.enum.join(", ")}.`; continue; }
      if (p.type === "integer" && !Number.isInteger(n)) { errs[k] = "Enter a whole number."; continue; }
      if (p.minimum !== undefined && n < p.minimum) { errs[k] = `Must be at least ${p.minimum}.`; continue; }
      if (p.maximum !== undefined && n > p.maximum) errs[k] = `Must be at most ${p.maximum}.`;
      continue;
    }
    if (p.enum && !p.enum.includes(raw)) { errs[k] = `Choose one of: ${p.enum.join(", ")}.`; continue; }
    if (p.minLength !== undefined && raw.length < p.minLength) { errs[k] = `Must be at least ${p.minLength} characters.`; continue; }
    if (p.maxLength !== undefined && raw.length > p.maxLength) { errs[k] = `Must be at most ${p.maxLength} characters.`; continue; }
    if (p.format === "uuid" && !UUID.test(raw)) errs[k] = "Enter a UUID like 123e4567-e89b-42d3-a456-426614174000.";
  }
  return errs;
}

/** Typed params object for the propose call; empty optional fields are left out. Call after `validateParams` returns no errors. */
export function buildParams(d: ParamsDescriptor, v: FormValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(d.properties)) {
    const raw = (v[k] ?? "").trim();
    if (raw === "") continue;
    out[k] = p.type === "boolean" ? raw === "true" : p.type === "string" ? (v[k] ?? "") : Number(raw);
  }
  return out;
}

/** Short constraint text shown under a field and referenced by aria-describedby. */
export function hintFor(p: ParamProp, required: boolean): string {
  const bits: string[] = [required ? "Required" : "Optional"];
  if (p.type === "integer") bits.push("whole number");
  if (p.minimum !== undefined && p.maximum !== undefined) bits.push(`${p.minimum} to ${p.maximum}`);
  else if (p.minimum !== undefined) bits.push(`at least ${p.minimum}`);
  else if (p.maximum !== undefined) bits.push(`at most ${p.maximum}`);
  if (p.minLength !== undefined || p.maxLength !== undefined) bits.push(`${p.minLength ?? 0} to ${p.maxLength ?? "any"} characters`);
  if (p.format === "uuid") bits.push("UUID");
  if (p.description) bits.push(p.description);
  return bits.join(", ");
}
