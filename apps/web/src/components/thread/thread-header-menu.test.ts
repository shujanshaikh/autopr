// @vitest-environment jsdom

import { describe, expect, it } from "vite-plus/test";

import { isChangesPanelShortcut } from "./thread-header-menu";

const press = (init: KeyboardEventInit) => isChangesPanelShortcut(new KeyboardEvent("keydown", init));

describe("isChangesPanelShortcut", () => {
  it("matches Shift+Cmd+G and Shift+Ctrl+G", () => {
    expect(press({ key: "G", metaKey: true, shiftKey: true })).toBe(true);
    expect(press({ key: "g", ctrlKey: true, shiftKey: true })).toBe(true);
  });

  it("ignores plain, unshifted, and Alt combinations", () => {
    expect(press({ key: "g" })).toBe(false);
    expect(press({ key: "g", metaKey: true })).toBe(false);
    expect(press({ key: "g", metaKey: true, shiftKey: true, altKey: true })).toBe(false);
  });
});
