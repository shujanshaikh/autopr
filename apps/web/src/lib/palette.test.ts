// @vitest-environment jsdom

import { runInThisContext } from "node:vm";

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { paletteScript, setPalette, usePalette } from "./palette";

const runScript = () => runInThisContext(paletteScript);

afterEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.palette;
});

describe("palette", () => {
  it("applies the saved palette before render", () => {
    localStorage.setItem("autopr-palette", "catppuccin");
    runScript();
    expect(document.documentElement.dataset.palette).toBe("catppuccin");
  });

  it("falls back to the default for unknown or missing palettes", () => {
    localStorage.setItem("autopr-palette", "not-a-theme");
    runScript();
    expect(document.documentElement.dataset.palette).toBe("autopr");

    localStorage.clear();
    runScript();
    expect(document.documentElement.dataset.palette).toBe("autopr");
  });

  it("persists a chosen palette and updates subscribers", () => {
    const { result } = renderHook(() => usePalette());
    expect(result.current).toBe("autopr");

    act(() => setPalette("gruvbox"));

    expect(result.current).toBe("gruvbox");
    expect(document.documentElement.dataset.palette).toBe("gruvbox");
    expect(localStorage.getItem("autopr-palette")).toBe("gruvbox");
  });
});
