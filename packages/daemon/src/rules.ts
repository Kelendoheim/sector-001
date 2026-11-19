import type { AlertEvent, Predicate, Reading, Rule } from "@sector-001/core";

type Scalar = number | string | boolean;

function holds(p: Predicate, v: Scalar): boolean {
  const t = p.value;
  switch (p.op) {
    case "==": return v === t;
    case "!=": return v !== t;
    default: {
      if (typeof v !== "number" || typeof t !== "number") return false;
      if (p.op === ">") return v > t;
      if (p.op === ">=") return v >= t;
      if (p.op === "<") return v < t;
      return v <= t;
    }
  }
}

/** "*.memory.used_pct" matches any single leading segment; "docker.*" matches any suffix. */
export function metricMatches(pattern: string, metric: string): boolean {
  if (pattern === metric) return true;
  if (!pattern.includes("*")) return false;
  const re = new RegExp("^" + pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^.]+(?:\\.[^.]+)*?") + "$");
  return re.test(metric);
}

function render(tpl: string, r: Reading): string {
  return tpl
    .replaceAll("{source}", r.source).replaceAll("{metric}", r.metric)
    .replaceAll("{value}", String(r.value)).replaceAll("{unit}", r.unit ?? "")
    .replace(/\{tag\.([A-Za-z0-9_]+)\}/g, (_m, k: string) => r.tags?.[k] ?? "?");
}

interface Track { since: number | null; firing: boolean }

/** Edge-triggered rule evaluation: emits one `firing` when a condition has held for forMs, one `resolved` after. */
export class RulesEngine {
  private readonly tracks = new Map<string, Track>();
  private seq = 0;
  constructor(private readonly rules: Rule[]) {}

  evaluate(r: Reading): AlertEvent[] {
    const out: AlertEvent[] = [];
    for (const rule of this.rules) {
      if (rule.source && rule.source !== r.source) continue;
      if (!metricMatches(rule.metric, r.metric)) continue;
      const key = `${rule.id}|${r.source}|${r.metric}`;
      const tr = this.tracks.get(key) ?? { since: null, firing: false };
      this.tracks.set(key, tr);
      // While firing, a rule with clearWhen stays firing until clearWhen holds (hysteresis).
      const ok = tr.firing && rule.clearWhen ? !holds(rule.clearWhen, r.value) : holds(rule.when, r.value);
      if (ok) {
        tr.since ??= r.at;
        if (!tr.firing && r.at - tr.since >= rule.forMs) {
          tr.firing = true;
          out.push(this.event(rule, r, "firing"));
        }
      } else {
        tr.since = null;
        if (tr.firing) {
          tr.firing = false;
          out.push(this.event(rule, r, "resolved"));
        }
      }
    }
    return out;
  }

  private event(rule: Rule, r: Reading, state: "firing" | "resolved"): AlertEvent {
    const plain = state === "resolved" ? `${r.source} ${r.metric} is now ${r.value}${r.unit ?? ""} (was firing)`
      : rule.plain ? render(rule.plain, r)
      : `${r.source} ${r.metric} = ${r.value}${r.unit ?? ""} (${state})`;
    return {
      id: `${rule.id}-${++this.seq}`, ruleId: rule.id, severity: rule.severity, state,
      message: state === "firing" ? render(rule.message, r) : `All clear: ${r.metric} at ${r.value}${r.unit ?? ""}`,
      plain, source: r.source, metric: r.metric, value: r.value, at: r.at,
    };
  }
}
