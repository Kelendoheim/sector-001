import { describe, expect, it } from "vitest";
import { buildParams, initialValues, validateParams, type ParamsDescriptor } from "../src/lib/params.js";

const D: ParamsDescriptor = {
  type: "object", supported: true, hasRules: false, required: ["node", "pct", "mode"],
  properties: {
    node: { type: "integer", minimum: 1, maximum: 8 }, pct: { type: "number", minimum: 0, maximum: 100 },
    mode: { type: "string", enum: ["a", "b"] }, on: { type: "boolean" },
    name: { type: "string", minLength: 2, maxLength: 5 }, id: { type: "string", format: "uuid" },
  },
};
const UUID = "123e4567-e89b-42d3-a456-426614174000";

describe("validateParams (mirrors the server; server stays authoritative)", () => {
  it("passes a valid set and ignores empty optionals", () => {
    expect(validateParams(D, { node: "2", pct: "50.5", mode: "a", on: "", name: "", id: "" })).toEqual({});
  });
  it("requires required fields", () => {
    expect(Object.keys(validateParams(D, { node: "", pct: "", mode: "" })).sort()).toEqual(["mode", "node", "pct"]);
  });
  it("integer, range, NaN and exponent handling", () => {
    expect(validateParams(D, { node: "1.5", pct: "1", mode: "a" }).node).toMatch(/whole number/i);
    expect(validateParams(D, { node: "9", pct: "1", mode: "a" }).node).toMatch(/at most 8/i);
    expect(validateParams(D, { node: "0", pct: "1", mode: "a" }).node).toMatch(/at least 1/i);
    expect(validateParams(D, { node: "abc", pct: "1", mode: "a" }).node).toMatch(/number/i);
    expect(validateParams(D, { node: "2", pct: "101", mode: "a" }).pct).toMatch(/at most 100/i);
    expect(validateParams(D, { node: "2", pct: "Infinity", mode: "a" }).pct).toBeDefined();
  });
  it("enum, string length and uuid", () => {
    expect(validateParams(D, { node: "2", pct: "1", mode: "zzz" }).mode).toMatch(/one of/i);
    const base = { node: "2", pct: "1", mode: "a" };
    expect(validateParams(D, { ...base, name: "x" }).name).toMatch(/at least 2/i);
    expect(validateParams(D, { ...base, name: "toolong" }).name).toMatch(/at most 5/i);
    expect(validateParams(D, { ...base, id: "nope" }).id).toMatch(/uuid/i);
    expect(validateParams(D, { ...base, id: UUID })).toEqual({});
  });
  it("unsupported descriptors validate nothing client-side", () => {
    expect(validateParams({ ...D, supported: false }, { node: "" })).toEqual({});
  });
});

describe("buildParams", () => {
  it("converts to typed values and omits empty optionals", () => {
    expect(buildParams(D, { node: "2", pct: "50.5", mode: "b", on: "true", name: "", id: "" })).toEqual({ node: 2, pct: 50.5, mode: "b", on: true });
    expect(buildParams(D, { node: "2", pct: "0", mode: "a", on: "false" })).toEqual({ node: 2, pct: 0, mode: "a", on: false });
  });
});

describe("initialValues", () => {
  it("starts empty, and required bounded numbers at their minimum so a range input is valid", () => {
    expect(initialValues(D)).toMatchObject({ node: "1", pct: "0", mode: "", on: "", name: "", id: "" });
  });
});
