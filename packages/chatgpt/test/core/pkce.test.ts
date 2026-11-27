import { describe, expect, test } from "vite-plus/test";
import { randomToken } from "../../src/core/pkce.ts";

describe("randomToken", () => {
  test("produces unique url-safe values", () => {
    const values = new Set(Array.from({ length: 100 }, () => randomToken(16)));
    expect(values.size).toBe(100);
    for (const value of values) expect(value).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
