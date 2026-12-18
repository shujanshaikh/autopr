// @vitest-environment jsdom
// @vitest-environment-options { "runScripts": "dangerously" }

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const root = document.documentElement;
const rootStyle = () => Object.fromEntries(
  Array.from(root.style).map((property) => [property, root.style.getPropertyValue(property)]),
);

async function loadAppearance() {
  vi.resetModules();
  return { ...await import("./appearance"), ...await import("./palette") };
}

beforeEach(() => {
  root.dataset.palette = "autopr";
});

afterEach(() => {
  localStorage.clear();
  root.removeAttribute("style");
  delete root.dataset.customColors;
});

describe("appearance", () => {
  it("applies text sizes and diff colors, and removes them again at the defaults", async () => {
    const { updateAppearance } = await loadAppearance();
    updateAppearance({ chatTextSize: "large", codeTextSize: "extra-large", diffColors: "blue-orange" });
    expect(root.style.getPropertyValue("--chat-text-scale")).toBe("1.15");
    expect(root.style.getPropertyValue("--code-text-size")).toBe("16px");
    expect(root.style.getPropertyValue("--diff-added")).toBe("var(--diff-blue)");
    expect(root.style.getPropertyValue("--diffs-addition-color-override")).toBe("var(--diff-blue)");

    updateAppearance({ chatTextSize: "default", codeTextSize: "default", diffColors: "green-red" });
    expect(root.getAttribute("style") ?? "").toBe("");
  });

  it("keeps custom colors with the theme they were made for", async () => {
    const { setPalette, setThemeColors } = await loadAppearance();
    setThemeColors("autopr", "dark", { accent: "#ff8800" });
    expect(root.style.getPropertyValue("--pd-primary")).toBe("#ff8800");
    expect(root.dataset.customColors).toBeTruthy();

    setPalette("nord");
    expect(root.style.getPropertyValue("--pd-primary")).toBe("");
    expect(root.dataset.customColors).toBeUndefined();

    setPalette("autopr");
    expect(root.style.getPropertyValue("--pd-primary")).toBe("#ff8800");

    setThemeColors("autopr", "dark", {});
    expect(root.dataset.customColors).toBeUndefined();
  });

  it("restores the look before the app loads", async () => {
    const { appearanceScript, setThemeColors, updateAppearance } = await loadAppearance();
    updateAppearance({ chatTextSize: "small" });
    setThemeColors("autopr", "light", { background: "#fff8e7" });
    const style = rootStyle();
    const { customColors } = root.dataset;
    root.removeAttribute("style");
    delete root.dataset.customColors;

    const script = document.createElement("script");
    script.textContent = appearanceScript;
    document.head.append(script);
    expect(style).toMatchObject({ "--chat-text-scale": "0.9", "--pl-panel": "#fff8e7" });
    expect(rootStyle()).toEqual(style);
    expect(root.dataset.customColors).toBe(customColors);
  });

  it("ignores stored values it does not know", async () => {
    localStorage.setItem("autopr-appearance", JSON.stringify({
      chatTextSize: "huge",
      hiddenPullRequestFiles: ["tests", "nope"],
      colors: { autopr: { dark: { accent: "red; } body {", border: "#abc" } } },
    }));
    const { updateAppearance } = await loadAppearance();
    updateAppearance({});
    expect(JSON.parse(localStorage.getItem("autopr-appearance")!)).toMatchObject({
      chatTextSize: "default",
      hiddenPullRequestFiles: ["tests"],
      colors: { autopr: { dark: { border: "#aabbcc" } } },
    });
    expect(root.style.getPropertyValue("--pd-primary")).toBe("");
  });

  it("follows a change made in another tab", async () => {
    const { updateAppearance } = await loadAppearance();
    updateAppearance({ chatTextSize: "small" });
    localStorage.setItem("autopr-appearance", JSON.stringify({ chatTextSize: "large" }));
    window.dispatchEvent(new StorageEvent("storage", { key: "autopr-appearance" }));
    expect(root.style.getPropertyValue("--chat-text-scale")).toBe("1.15");
  });
});
