import { chevronDown, chevronsUpDown, plus, type IconShape } from "@autopr/ui/lib/icon-shapes";

import { shapePaths } from "./icon-markup";

const box = "M5.5 2.5h5a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3h-5a3 3 0 0 1-3-3v-5a3 3 0 0 1 3-3z";

function icon(selector: string, shape: IconShape) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${shapePaths(shape, "black")}</svg>`;
  const mask = `url("data:image/svg+xml,${encodeURIComponent(svg)}") center / 100% 100% no-repeat`;
  return `${selector} { background: currentColor; -webkit-mask: ${mask}; mask: ${mask}; }
${selector} > use { display: none; }`;
}

export const DIFF_ICON_CSS = [
  icon('[data-change-icon="change"]', { line: box, solid: "M6.5 8a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0z" }),
  icon('[data-change-icon="new"]', { line: `${box}M8 5.5v5M5.5 8h5` }),
  icon('[data-change-icon="deleted"]', { line: `${box}M5.5 8h5` }),
  icon('[data-change-icon^="rename"]', { line: `${box}M5.5 8h5M8.5 6l2 2-2 2` }),
  icon("[data-rename-icon]", { line: "M3 8h10M9.5 4.5 13 8l-3.5 3.5" }),
  icon(":is([data-expand-up], [data-expand-down]) > [data-icon]", chevronDown),
  icon("[data-expand-both] > [data-icon]", chevronsUpDown),
  icon("[data-utility-button] > svg", plus),
].join("\n");
