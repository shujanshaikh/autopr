export const THEME_COLORS = ["accent", "background", "foreground", "sidebar", "muted", "border"] as const;

export type ThemeColor = (typeof THEME_COLORS)[number];
export type ThemeMode = "light" | "dark";
export type ThemeColors = Partial<Record<ThemeColor, string>>;

const COLOR_TOKEN = {
  accent: "primary",
  background: "panel",
  foreground: "fg",
  sidebar: "sidebar",
  muted: "muted",
  border: "border",
} satisfies Record<ThemeColor, string>;

const tokenPrefix = (mode: ThemeMode) => (mode === "dark" ? "--pd-" : "--pl-");

export const THEME_COLOR_PROPERTIES = (["light", "dark"] as const).flatMap((mode) =>
  ["bg", "on-primary", ...Object.values(COLOR_TOKEN)].map((token) => `${tokenPrefix(mode)}${token}`));

export function normalizeHex(value: string): string | undefined {
  const digits = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim())?.[1]?.toLowerCase();
  if (!digits) return undefined;
  return `#${digits.length === 3 ? digits.replace(/./g, "$&$&") : digits}`;
}

export function parseThemeColors(value: unknown): ThemeColors {
  if (!value || typeof value !== "object") return {};
  const stored = value as Partial<Record<ThemeColor, unknown>>;
  const colors: ThemeColors = {};
  for (const color of THEME_COLORS) {
    const hex = typeof stored[color] === "string" ? normalizeHex(stored[color]) : undefined;
    if (hex) colors[color] = hex;
  }
  return colors;
}

function luminance(hex: string) {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

export function readableTextOn(hex: string) {
  return 1.05 / (luminance(hex) + 0.05) >= 3 ? "#ffffff" : "#111111";
}

export function themeColorStyle(mode: ThemeMode, colors: ThemeColors): Record<string, string> {
  const prefix = tokenPrefix(mode);
  const style: Record<string, string> = {};
  if (colors.background) {
    style[`${prefix}bg`] = colors.background;
    style[`${prefix}sidebar`] = `color-mix(in oklab, ${colors.background} 94%, black)`;
  }
  if (colors.background || colors.foreground) {
    style[`${prefix}muted`] = `color-mix(in oklab, var(${prefix}fg) 66%, var(${prefix}panel))`;
    style[`${prefix}border`] = `color-mix(in oklab, var(${prefix}fg) 14%, var(${prefix}panel))`;
  }
  if (colors.accent) style[`${prefix}on-primary`] = readableTextOn(colors.accent);
  for (const color of THEME_COLORS) {
    const hex = colors[color];
    if (hex) style[`${prefix}${COLOR_TOKEN[color]}`] = hex;
  }
  return style;
}

export function resolveThemeColors(palette: string, mode: ThemeMode, colors: ThemeColors): Record<ThemeColor, string> {
  const probe = document.createElement("span");
  probe.hidden = true;
  probe.dataset.palette = palette;
  for (const [property, value] of Object.entries(themeColorStyle(mode, colors))) probe.style.setProperty(property, value);
  document.body.append(probe);
  const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });

  const resolve = (color: ThemeColor) => {
    const custom = colors[color];
    if (custom) return custom;
    if (!canvas) return "#000000";
    probe.style.color = `var(${tokenPrefix(mode)}${COLOR_TOKEN[color]})`;
    canvas.fillStyle = getComputedStyle(probe).color;
    canvas.fillRect(0, 0, 1, 1);
    const [red = 0, green = 0, blue = 0] = canvas.getImageData(0, 0, 1, 1).data;
    return `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  };
  const resolved = {
    accent: resolve("accent"),
    background: resolve("background"),
    foreground: resolve("foreground"),
    sidebar: resolve("sidebar"),
    muted: resolve("muted"),
    border: resolve("border"),
  };
  probe.remove();
  return resolved;
}
