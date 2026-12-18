import { describe, expect, it } from "vite-plus/test";

import { normalizeHex, readableTextOn, themeColorStyle } from "./theme-colors";

describe("theme colors", () => {
  it.each([
    ["#FF8800", "#ff8800"],
    ["f80", "#ff8800"],
    [" #abcdef ", "#abcdef"],
    ["#ff88", undefined],
    ["red", undefined],
  ])("reads %s as %s", (value, hex) => {
    expect(normalizeHex(value)).toBe(hex);
  });

  it("picks button text that stays readable on the accent", () => {
    expect(readableTextOn("#5b5bd6")).toBe("#ffffff");
    expect(readableTextOn("#ffd60a")).toBe("#111111");
  });

  it("derives the sidebar, borders and secondary text from a new background unless they are set", () => {
    const derived = themeColorStyle("dark", { background: "#102030" });
    expect(derived).toMatchObject({ "--pd-bg": "#102030", "--pd-panel": "#102030" });
    expect(Object.keys(derived)).toEqual(expect.arrayContaining(["--pd-sidebar", "--pd-border", "--pd-muted"]));
    expect(themeColorStyle("dark", { background: "#102030", border: "#445566" })["--pd-border"]).toBe("#445566");
  });
});
