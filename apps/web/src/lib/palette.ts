import { useSyncExternalStore } from "react";

export const MODE_OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

export const PALETTES = [
  { id: "autopr", label: "Autopr" },
  { id: "oled", label: "OLED" },
  { id: "catppuccin", label: "Catppuccin" },
  { id: "dracula", label: "Dracula" },
  { id: "github", label: "GitHub" },
  { id: "gruvbox", label: "Gruvbox" },
  { id: "everforest", label: "Everforest" },
  { id: "kanagawa", label: "Kanagawa" },
  { id: "nord", label: "Nord" },
  { id: "one", label: "One" },
  { id: "rose-pine", label: "Rosé Pine" },
  { id: "solarized", label: "Solarized" },
  { id: "tokyo-night", label: "Tokyo Night" },
  { id: "ayu", label: "Ayu" },
  { id: "night-owl", label: "Night Owl" },
] as const;

export type PaletteId = (typeof PALETTES)[number]["id"];

const DEFAULT_PALETTE: PaletteId = "autopr";
const STORAGE_KEY = "autopr-palette";
const listeners = new Set<() => void>();

export const paletteScript = `try{var p=localStorage.getItem(${JSON.stringify(STORAGE_KEY)});document.documentElement.dataset.palette=${JSON.stringify(
  PALETTES.map((palette) => palette.id),
)}.indexOf(p)>-1?p:${JSON.stringify(DEFAULT_PALETTE)}}catch(e){}`;

function isPaletteId(value: unknown): value is PaletteId {
  return PALETTES.some((palette) => palette.id === value);
}

export function readPalette(): PaletteId {
  const value = document.documentElement.dataset.palette;
  return isPaletteId(value) ? value : DEFAULT_PALETTE;
}

function applyPalette(id: PaletteId) {
  document.documentElement.dataset.palette = id;
  for (const listener of listeners) listener();
}

export function subscribeToPalette(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setPalette(id: PaletteId) {
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {}
  applyPalette(id);
}

export function usePalette() {
  return useSyncExternalStore(subscribeToPalette, readPalette, () => DEFAULT_PALETTE);
}
