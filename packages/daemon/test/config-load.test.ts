import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.js";

describe("resolveConfig", () => {
  it("an explicit SECTOR_CONFIG that does not exist is an error, never a silent demo fallback", () => {
    expect(() => resolveConfig({ SECTOR_CONFIG: "/nope/config.yaml" }, () => false)).toThrow(/SECTOR_CONFIG.*not found/);
  });
  it("with no explicit path and no default file, falls back to demo defaults", () => {
    expect(resolveConfig({}, () => false).mode).toBe("demo");
  });
});
