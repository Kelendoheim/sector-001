import { describe, expect, it } from "vitest";
import type { Adapter, Reading } from "@sector-001/core";
import { startSubscriptions } from "../src/subscribe.js";

describe("startSubscriptions", () => {
  it("subscribes only push adapters, ingests their readings and unsubscribes all on stop", () => {
    const got: Reading[] = []; let off = 0; let emit!: (r: Reading) => void;
    const push: Adapter = { id: "a", kind: "t", subscribe(e) { emit = e; return () => { off++; }; } };
    const pollOnly: Adapter = { id: "b", kind: "t", poll: async () => [] };
    const stop = startSubscriptions([push, pollOnly], (r) => got.push(r));
    emit({ source: "a", metric: "m", value: 1, at: 1 });
    expect(got).toHaveLength(1);
    stop(); expect(off).toBe(1);
  });
  it("a subscribe that throws does not stop the others", () => {
    let ok = 0;
    const bad: Adapter = { id: "a", kind: "t", subscribe() { throw new Error("x"); } };
    const good: Adapter = { id: "b", kind: "t", subscribe() { return () => { ok++; }; } };
    startSubscriptions([bad, good], () => {})(); expect(ok).toBe(1);
  });
});
