import { z } from "zod";

export const Severity = z.enum(["info", "caution", "warning", "critical"]);
export type Severity = z.infer<typeof Severity>;

/** One measurement from one source. Everything on the dashboard is a Reading. */
export const Reading = z.object({
  source: z.string().min(1),          // adapter instance id, e.g. "sim", "unifi-main"
  metric: z.string().min(1),          // dotted name, e.g. "node2.memory.used_pct"
  value: z.union([z.number(), z.string(), z.boolean()]),
  unit: z.string().optional(),
  at: z.number().int().nonnegative(), // epoch ms
  tags: z.record(z.string(), z.string()).optional(),
});
export type Reading = z.infer<typeof Reading>;

export const AlertEvent = z.object({
  id: z.string(),
  ruleId: z.string(),
  severity: Severity,
  state: z.enum(["firing", "resolved"]),
  message: z.string(),   // themed text
  plain: z.string(),     // always-present plain-English text with the real numbers
  source: z.string(),
  metric: z.string(),
  value: z.union([z.number(), z.string(), z.boolean()]),
  at: z.number().int().nonnegative(),
});
export type AlertEvent = z.infer<typeof AlertEvent>;

/** Messages the daemon sends to UI clients over the WebSocket. */
export const ServerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), version: z.string(), mode: z.enum(["demo", "live"]) }),
  z.object({ type: z.literal("snapshot"), readings: z.array(Reading), alerts: z.array(AlertEvent) }),
  z.object({ type: z.literal("reading"), reading: Reading }),
  z.object({ type: z.literal("alert"), alert: AlertEvent }),
  z.object({ type: z.literal("command"), event: z.enum(["proposed", "executed", "rejected", "expired"]), id: z.string(), adapter: z.string(), command: z.string(), summary: z.string().optional(), ok: z.boolean().optional(), at: z.number().int().nonnegative() }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

export const Predicate = z.object({
  op: z.enum([">", ">=", "<", "<=", "==", "!="]),
  value: z.union([z.number(), z.string(), z.boolean()]),
});
export type Predicate = z.infer<typeof Predicate>;

export const Rule = z.object({
  id: z.string().min(1),
  metric: z.string().min(1),        // exact metric name, or prefix ending in ".*"
  source: z.string().optional(),
  when: Predicate,
  forMs: z.number().int().nonnegative().default(0),
  /** Hysteresis: once firing, stay firing until this holds (defaults to the negation of `when`). */
  clearWhen: Predicate.optional(),
  severity: Severity,
  message: z.string(),              // template: {source} {metric} {value} {unit}
  plain: z.string().optional(),
  /** Optional automation: invoke an adapter command when this rule fires. Inert unless `allowAutomation` is true. */
  command: z.object({ adapter: z.string().min(1), command: z.string().min(1), params: z.record(z.string(), z.unknown()).optional() }).optional(),
  /** Explicit opt-in; without it `command` is ignored (and the attempt is audited). */
  allowAutomation: z.boolean().optional(),
  /** Additionally required for commands that start irrigation. */
  allowIrrigation: z.boolean().optional(),
});
export type Rule = z.infer<typeof Rule>;

export const CommandRisk = z.enum(["low", "medium", "high"]);
export type CommandRisk = z.infer<typeof CommandRisk>;

/** A command an adapter can run. Declared with a params schema; disabled until allow-listed in config. */
export interface CommandSpec<S extends z.ZodType = z.ZodType> {
  readonly name: string;
  readonly description: string;
  readonly paramsSchema: S;
  /** Moves or switches something in the real world: always needs a human confirm step. */
  readonly physical: boolean;
  readonly risk: CommandRisk;
  /** Starts or schedules watering. Automation needs the rule flag `allowIrrigation` on top of `allowAutomation`. */
  readonly irrigation?: boolean;
  /** Optional hand-written form descriptor; when absent the API derives one from `paramsSchema`. Display only: the schema stays authoritative. */
  readonly paramsDescriptor?: ParamsDescriptor;
}

/** One field of a command's params, in the small JSON-Schema subset the UI form understands. Whitelisted keys only. */
export interface ParamProp {
  type: "string" | "number" | "integer" | "boolean";
  description?: string;
  enum?: Array<string | number>;
  minimum?: number; maximum?: number; minLength?: number; maxLength?: number;
  /** `uuid` when the schema is a UUID string; the server's schema stays authoritative. */
  format?: "uuid";
}
export interface ParamsDescriptor {
  type: "object";
  properties: Record<string, ParamProp>;
  required: string[];
  /** False when the schema has shapes the form cannot express (unions, arrays, nesting, too large): the UI shows raw JSON only. */
  supported: boolean;
  /** True when the schema has cross-field rules (refine) that are not described; only the server can judge those. */
  hasRules: boolean;
}

export const MAX_DESCRIPTOR_BYTES = 8 * 1024;
const MAX_PROPS = 24; const MAX_ENUM = 64; const MAX_DESC = 200;
const UUID_SHAPE = /\[0-9a-f\]\{8\}-\[0-9a-f\]\{4\}-.*\[0-9a-f\]\{12\}/i;
const UNSUPPORTED: ParamsDescriptor = { type: "object", properties: {}, required: [], supported: false, hasRules: false };

/** Derive a bounded, whitelisted form descriptor from a zod schema (zod v4 `z.toJSONSchema`). Never throws; unknown shapes give `supported:false`. */
export function describeParams(schema: z.ZodType): ParamsDescriptor {
  try {
    const hasRules = ((schema as unknown as { _zod?: { def?: { checks?: unknown[] } } })._zod?.def?.checks?.length ?? 0) > 0;
    const js = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as { type?: string; properties?: Record<string, Record<string, unknown>>; required?: string[] };
    if (js.type !== "object") return { ...UNSUPPORTED, hasRules };
    const entries = Object.entries(js.properties ?? {});
    if (entries.length > MAX_PROPS) return { ...UNSUPPORTED, hasRules };
    const properties: Record<string, ParamProp> = {};
    for (const [k, v] of entries) {
      const t = v.type;
      if (t !== "string" && t !== "number" && t !== "integer" && t !== "boolean") return { ...UNSUPPORTED, hasRules };
      const prop: ParamProp = { type: t };
      if (typeof v.description === "string") prop.description = v.description.slice(0, MAX_DESC);
      if (Array.isArray(v.enum)) {
        if (v.enum.length > MAX_ENUM || !v.enum.every((e) => typeof e === "string" || typeof e === "number")) return { ...UNSUPPORTED, hasRules };
        prop.enum = (v.enum as Array<string | number>).map((e) => (typeof e === "string" ? e.slice(0, 100) : e));
      }
      for (const key of ["minimum", "maximum", "minLength", "maxLength"] as const) if (typeof v[key] === "number" && Number.isFinite(v[key])) prop[key] = v[key] as number;
      if (v.format === "uuid" || (typeof v.pattern === "string" && UUID_SHAPE.test(v.pattern))) prop.format = "uuid";
      properties[k.slice(0, 64)] = prop;
    }
    const d: ParamsDescriptor = { type: "object", properties, required: (js.required ?? []).filter((r) => r in properties), supported: true, hasRules };
    return JSON.stringify(d).length > MAX_DESCRIPTOR_BYTES ? { ...UNSUPPORTED, hasRules } : d;
  } catch { return UNSUPPORTED; }
}

/** What the API exposes for a command: an explicit `paramsDescriptor` wins, otherwise it is derived from `paramsSchema`. */
export function descriptorFor(spec: Pick<CommandSpec, "paramsSchema" | "paramsDescriptor">): ParamsDescriptor {
  return spec.paramsDescriptor ?? describeParams(spec.paramsSchema);
}

export const CommandResult = z.object({ ok: z.boolean(), message: z.string().max(500).optional() });
export type CommandResult = z.infer<typeof CommandResult>;

/** Contract every integration implements. Keep this small: it is the extension point. */
export interface Adapter {
  readonly id: string;
  readonly kind: string;
  /** Pull-style: return fresh readings. Called on the adapter's interval. */
  poll?(): Promise<Reading[]>;
  /** Push-style: emit readings as they arrive; return an unsubscribe function. */
  subscribe?(emit: (r: Reading) => void): () => void;
  /** Declared commands by name. Absent or empty means read-only. */
  readonly commands?: Readonly<Record<string, CommandSpec>>;
  /** Runs a declared command. `params` has already been validated against that command's paramsSchema. */
  execute?(name: string, params: unknown): Promise<CommandResult>;
  close?(): Promise<void> | void;
}
