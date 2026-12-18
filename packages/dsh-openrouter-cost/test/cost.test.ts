import { describe, expect, it } from "vitest";
import { recordableCost } from "../src/cost.js";

describe("recordableCost", () => {
  it("records usage.cost when is_byok is false", () => {
    expect(recordableCost({ cost: 0.012345, is_byok: false })).toBe(0.012345);
  });

  it("records usage.cost when is_byok is omitted", () => {
    expect(recordableCost({ cost: 0.5 })).toBe(0.5);
  });

  it("records a zero cost", () => {
    expect(recordableCost({ cost: 0, is_byok: false })).toBe(0);
    expect(recordableCost({ cost: 0 })).toBe(0);
  });

  it("records nothing when is_byok is true", () => {
    expect(recordableCost({ cost: 1.5, is_byok: true })).toBeUndefined();
    expect(recordableCost({ cost: 0, is_byok: true })).toBeUndefined();
  });

  it("records nothing for a missing usage object", () => {
    expect(recordableCost(undefined)).toBeUndefined();
    expect(recordableCost(null)).toBeUndefined();
  });

  it("records nothing when cost is missing, negative, NaN, infinite, or not a number", () => {
    expect(recordableCost({})).toBeUndefined();
    expect(recordableCost({ cost: -0.01 })).toBeUndefined();
    expect(recordableCost({ cost: Number.NaN })).toBeUndefined();
    expect(recordableCost({ cost: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(recordableCost({ cost: "0.2" })).toBeUndefined();
    expect(recordableCost({ cost: null })).toBeUndefined();
    expect(recordableCost({ cost: true })).toBeUndefined();
  });
});
