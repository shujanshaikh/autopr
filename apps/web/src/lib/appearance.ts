import { useSyncExternalStore } from "react";

import { PALETTES, readPalette, subscribeToPalette, type PaletteId } from "./palette";
import { PULL_REQUEST_FILE_KINDS, type PullRequestFileKind } from "./pull-request-file-kind";
import { createStoredState } from "./stored-state";
import { parseThemeColors, THEME_COLOR_PROPERTIES, themeColorStyle, type ThemeColors, type ThemeMode } from "./theme-colors";

export const TEXT_SIZES = [
  { value: "small", label: "Small" },
  { value: "default", label: "Default" },
  { value: "large", label: "Large" },
  { value: "extra-large", label: "Extra large" },
] as const;
export const DIFF_COLORS = [
  { value: "green-red", label: "Green/red" },
  { value: "blue-orange", label: "Blue/orange" },
] as const;
export const MARKDOWN_VIEWS = [
  { value: "source", label: "Source" },
  { value: "preview", label: "Preview" },
] as const;

export type TextSize = (typeof TEXT_SIZES)[number]["value"];
export type DiffColors = (typeof DIFF_COLORS)[number]["value"];
export type MarkdownView = (typeof MARKDOWN_VIEWS)[number]["value"];

type CustomColors = Partial<Record<PaletteId, Partial<Record<ThemeMode, ThemeColors>>>>;

export type Appearance = {
  chatTextSize: TextSize;
  codeTextSize: TextSize;
  diffColors: DiffColors;
  markdownView: MarkdownView;
  hiddenPullRequestFiles: PullRequestFileKind[];
  colors: CustomColors;
};

const CHAT_TEXT_SCALE = { small: 0.9, default: 1, large: 1.15, "extra-large": 1.3 } satisfies Record<TextSize, number>;
const CODE_TEXT = {
  small: { fontSize: 11, lineHeight: 17 },
  default: { fontSize: 12, lineHeight: 19 },
  large: { fontSize: 14, lineHeight: 22 },
  "extra-large": { fontSize: 16, lineHeight: 25 },
} satisfies Record<TextSize, { fontSize: number; lineHeight: number }>;

const ROOT_STORAGE_KEY = "autopr-appearance-root";
const ROOT_PROPERTIES = [
  "--chat-text-scale",
  "--code-text-size",
  "--code-line-height",
  "--diff-added",
  "--diff-deleted",
  "--diffs-addition-color-override",
  "--diffs-deletion-color-override",
  ...THEME_COLOR_PROPERTIES,
];

function choice<T extends string>(options: readonly { value: T }[], stored: unknown, fallback: T): T {
  return options.find((option) => option.value === stored)?.value ?? fallback;
}

function parseCustomColors(stored: unknown): CustomColors {
  if (!stored || typeof stored !== "object") return {};
  const palettes = stored as Partial<Record<PaletteId, unknown>>;
  const colors: CustomColors = {};
  for (const { id } of PALETTES) {
    const modes = palettes[id];
    if (!modes || typeof modes !== "object") continue;
    const { light, dark } = modes as Partial<Record<ThemeMode, unknown>>;
    colors[id] = { light: parseThemeColors(light), dark: parseThemeColors(dark) };
  }
  return colors;
}

export function rootAppearance(appearance: Appearance, palette: PaletteId) {
  const style: Record<string, string> = {};
  if (appearance.chatTextSize !== "default") style["--chat-text-scale"] = String(CHAT_TEXT_SCALE[appearance.chatTextSize]);
  if (appearance.codeTextSize !== "default") {
    const { fontSize, lineHeight } = CODE_TEXT[appearance.codeTextSize];
    style["--code-text-size"] = `${fontSize}px`;
    style["--code-line-height"] = `${lineHeight}px`;
  }
  if (appearance.diffColors === "blue-orange") {
    style["--diff-added"] = "var(--diff-blue)";
    style["--diff-deleted"] = "var(--diff-orange)";
    style["--diffs-addition-color-override"] = "var(--diff-blue)";
    style["--diffs-deletion-color-override"] = "var(--diff-orange)";
  }
  const { light = {}, dark = {} } = appearance.colors[palette] ?? {};
  const colorStyle = { ...themeColorStyle("light", light), ...themeColorStyle("dark", dark) };
  return {
    style: { ...style, ...colorStyle },
    customColors: Object.values(colorStyle).join(" "),
  };
}

export const appearanceScript = `try{var a=JSON.parse(localStorage.getItem(${JSON.stringify(ROOT_STORAGE_KEY)})||"{}"),e=document.documentElement;for(var k in a.style)e.style.setProperty(k,a.style[k]);if(a.customColors)e.dataset.customColors=a.customColors}catch(_){}`;

function applyRootAppearance() {
  const root = document.documentElement;
  const next = rootAppearance(appearanceState.read(), readPalette());
  for (const property of ROOT_PROPERTIES) {
    const value = next.style[property];
    if (value === undefined) root.style.removeProperty(property);
    else root.style.setProperty(property, value);
  }
  if (next.customColors) root.dataset.customColors = next.customColors;
  else delete root.dataset.customColors;
  try {
    window.localStorage.setItem(ROOT_STORAGE_KEY, JSON.stringify(next));
  } catch {}
}

const appearanceState = createStoredState<Appearance>("autopr-appearance", (stored) => {
  const hidden = Array.isArray(stored.hiddenPullRequestFiles) ? stored.hiddenPullRequestFiles : [];
  return {
    chatTextSize: choice(TEXT_SIZES, stored.chatTextSize, "default"),
    codeTextSize: choice(TEXT_SIZES, stored.codeTextSize, "default"),
    diffColors: choice(DIFF_COLORS, stored.diffColors, "green-red"),
    markdownView: choice(MARKDOWN_VIEWS, stored.markdownView, "source"),
    hiddenPullRequestFiles: PULL_REQUEST_FILE_KINDS.map(({ value }) => value).filter((kind) => hidden.includes(kind)),
    colors: parseCustomColors(stored.colors),
  };
}, applyRootAppearance);

if (typeof window !== "undefined") {
  applyRootAppearance();
  subscribeToPalette(applyRootAppearance);
}

export const updateAppearance = appearanceState.update;

export function setThemeColors(palette: PaletteId, mode: ThemeMode, themeColors: ThemeColors) {
  const { colors } = appearanceState.read();
  updateAppearance({ colors: { ...colors, [palette]: { ...colors[palette], [mode]: themeColors } } });
}

export function useAppearance() {
  return useSyncExternalStore(appearanceState.subscribe, appearanceState.read, () => appearanceState.initial);
}

export function useCodeText() {
  return CODE_TEXT[useAppearance().codeTextSize];
}
