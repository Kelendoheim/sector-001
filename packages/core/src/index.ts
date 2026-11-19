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
