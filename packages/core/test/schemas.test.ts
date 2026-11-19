import { describe, expect, it } from "vitest";
import { AlertEvent, Reading, Rule, ServerMessage } from "../src/index.js";

describe("core schemas", () => {
  it("Reading accepts numbers, strings and booleans and rejects empty identifiers or negative time", () => {
    for (const value of [1, "up", false]) expect(Reading.safeParse({ source: "s", metric: "m", value, at: 1 }).success).toBe(true);
    expect(Reading.safeParse({ source: "", metric: "m", value: 1, at: 1 }).success).toBe(false);
    expect(Reading.safeParse({ source: "s", metric: "m", value: 1, at: -1 }).success).toBe(false);
    expect(Reading.safeParse({ source: "s", metric: "m", value: { x: 1 }, at: 1 }).success).toBe(false);
  });
  it("Rule defaults forMs to 0 and accepts an optional clearWhen", () => {
    const r = Rule.parse({ id: "r", metric: "m", when: { op: ">", value: 1 }, severity: "warning", message: "x" });
    expect(r.forMs).toBe(0);
    expect(Rule.safeParse({ ...r, clearWhen: { op: "<", value: 0 } }).success).toBe(true);
    expect(Rule.safeParse({ ...r, when: { op: "~", value: 1 } }).success).toBe(false);
  });
  it("ServerMessage is a discriminated union and rejects unknown types", () => {
    expect(ServerMessage.safeParse({ type: "hello", version: "1", mode: "demo" }).success).toBe(true);
    expect(ServerMessage.safeParse({ type: "hello", version: "1", mode: "other" }).success).toBe(false);
    expect(ServerMessage.safeParse({ type: "nope" }).success).toBe(false);
  });
  it("AlertEvent requires both themed and plain text", () => {
    const base = { id: "1", ruleId: "r", severity: "critical", state: "firing", message: "m", plain: "p", source: "s", metric: "x", value: 1, at: 1 };
    expect(AlertEvent.safeParse(base).success).toBe(true);
    const { plain: _plain, ...noPlain } = base; // eslint-disable-line @typescript-eslint/no-unused-vars -- destructure to omit a key
    expect(AlertEvent.safeParse(noPlain).success).toBe(false);
  });
});

describe("command contract", () => {
  it("accepts command events and rules with automation flags", async () => {
    const { ServerMessage, Rule } = await import("../src/index.js");
    expect(ServerMessage.safeParse({ type: "command", event: "proposed", id: "x", adapter: "sim", command: "ping", at: 1 }).success).toBe(true);
    expect(ServerMessage.safeParse({ type: "command", event: "bogus", id: "x", adapter: "sim", command: "ping", at: 1 }).success).toBe(false);
    const r = Rule.parse({ id: "r", metric: "m", when: { op: ">", value: 1 }, severity: "info", message: "m", command: { adapter: "sim", command: "ping" }, allowAutomation: true });
    expect(r.allowAutomation).toBe(true);
    expect(Rule.parse({ id: "r", metric: "m", when: { op: ">", value: 1 }, severity: "info", message: "m" }).allowAutomation).toBeUndefined();
  });
});
