import { describe, expect, test } from "bun:test";
import { formatImageUsage, imageCount } from "./usage-display.ts";

describe("imageCount", () => {
  test("passes through a positive count", () => {
    expect(imageCount(1)).toBe(1);
    expect(imageCount(7)).toBe(7);
  });
  test("treats zero as nothing to show", () => {
    expect(imageCount(0)).toBe(0);
  });
  test("drops an absent field from SDKs that do not record images", () => {
    expect(imageCount(undefined)).toBe(0);
  });
  test("drops malformed counts rather than rendering them", () => {
    for (const value of [-1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 2]) {
      expect(imageCount(value)).toBe(0);
    }
  });
});

describe("formatImageUsage", () => {
  test("formats the CLI suffix as its own unit", () => {
    expect(formatImageUsage(2)).toBe(" | images: 2");
    expect(formatImageUsage(1)).toBe(" | images: 1");
  });
  test("leaves old rows and zero counts unadorned", () => {
    for (const value of [undefined, 0, -1, 1.5, NaN, Infinity]) {
      expect(formatImageUsage(value)).toBe("");
    }
  });
});
