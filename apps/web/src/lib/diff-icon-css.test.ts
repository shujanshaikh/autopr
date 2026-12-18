// @vitest-environment jsdom

import { describe, expect, it } from "vite-plus/test";

import { DIFF_ICON_CSS } from "./diff-icon-css";

describe("DIFF_ICON_CSS", () => {
  it("hides only the viewer's own shapes, never a whole icon", () => {
    const style = document.createElement("style");
    style.textContent = DIFF_ICON_CSS;
    document.head.append(style);
    document.body.innerHTML = ["up", "down", "both"]
      .map((direction) => `<div data-expand-${direction}><svg data-icon><use /></svg></div>`)
      .join("");

    const displays = (selector: string) => [...document.querySelectorAll(selector)].map((element) => getComputedStyle(element).display);
    expect(displays("svg")).not.toContain("none");
    expect(displays("use")).toEqual(["none", "none", "none"]);
  });
});
