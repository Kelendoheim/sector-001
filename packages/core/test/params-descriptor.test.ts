import { describe, expect, it } from "vitest";
import { z } from "zod";
import { describeParams, MAX_DESCRIPTOR_BYTES } from "../src/index.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("describeParams", () => {
  it("describes numbers, ints, ranges, enums, booleans, strings and uuids", () => {
    const d = describeParams(z.object({
      node: z.number().int().min(1).max(8), pct: z.number().min(0).max(100), mode: z.enum(["a", "b"]), on: z.boolean().optional(),
      name: z.string().min(1).max(64), id: z.string().regex(UUID), id2: z.string().uuid().optional(),
    }).strict());
    expect(d.required.sort()).toEqual(["id", "mode", "name", "node", "pct"]);
    expect(d.properties.node).toMatchObject({ type: "integer", minimum: 1, maximum: 8 });
    expect(d.properties.pct).toMatchObject({ type: "number", minimum: 0, maximum: 100 });
    expect(d.properties.mode).toMatchObject({ type: "string", enum: ["a", "b"] });
    expect(d.properties.on).toMatchObject({ type: "boolean" });
    expect(d.properties.name).toMatchObject({ type: "string", minLength: 1, maxLength: 64 });
    expect(d.properties.id).toMatchObject({ type: "string", format: "uuid" });
    expect(d.properties.id2).toMatchObject({ type: "string", format: "uuid" });
    expect(d.supported).toBe(true);
  });
  it("an empty object schema has no properties", () => { expect(describeParams(z.object({}).strict())).toMatchObject({ properties: {}, required: [], supported: true }); });
  it("keeps refinements it cannot express as human-readable notes? no: flags them via `hasRules` so the UI says the server decides", () => {
    const d = describeParams(z.object({ a: z.string().optional(), b: z.string().optional() }).refine((p) => (p.a === undefined) !== (p.b === undefined), { message: "give exactly one of a or b" }));
    expect(d.hasRules).toBe(true);
    expect(describeParams(z.object({ a: z.string() })).hasRules).toBe(false);
  });
  it("non-object or unrepresentable schemas yield supported:false (UI falls back to raw JSON)", () => {
    expect(describeParams(z.string()).supported).toBe(false);
    expect(describeParams(z.object({ a: z.union([z.string(), z.object({ x: z.number() })]) })).supported).toBe(false);
    expect(describeParams(z.object({ a: z.array(z.number()) })).supported).toBe(false);
  });
  it("is bounded: many properties, huge enums and long patterns are cut or rejected", () => {
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`p${i}`, z.number()]));
    const d = describeParams(z.object(many));
    expect(d.supported).toBe(false);
    const big = describeParams(z.object({ e: z.enum(Array.from({ length: 500 }, (_, i) => `v${i}`) as [string, ...string[]]) }));
    expect(big.supported).toBe(false);
    expect(JSON.stringify(describeParams(z.object({ s: z.string().max(10).describe("x".repeat(5000)) }))).length).toBeLessThan(MAX_DESCRIPTOR_BYTES);
  });
  it("only whitelisted keys leave the function (no default values leak, descriptions are cut)", () => {
    const d = describeParams(z.object({ s: z.string().default("hunter2-secret").describe("y".repeat(1000)) }));
    expect(JSON.stringify(d)).not.toContain("hunter2");
    expect(d.properties.s!.description!.length).toBeLessThanOrEqual(200);
    expect(d.required).toEqual([]); // defaulted => not required of the caller
  });
  it("prefers an explicit paramsDescriptor on a spec", async () => {
    const { descriptorFor } = await import("../src/index.js");
    const spec = { name: "x", description: "d", paramsSchema: z.object({ a: z.number() }), physical: false, risk: "low" as const };
    expect(descriptorFor(spec).properties.a).toBeDefined();
    const over = { type: "object" as const, properties: { z: { type: "string" as const } }, required: [], supported: true, hasRules: false };
    expect(descriptorFor({ ...spec, paramsDescriptor: over })).toEqual(over);
  });
});
