import { cn } from "@autopr/ui/lib/utils";
import { ChevronRight } from "@autopr/ui/components/icons";
import { useTheme } from "next-themes";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "#/components/settings/settings-section";
import { setThemeColors, useAppearance } from "#/lib/appearance";
import { PALETTES, usePalette } from "#/lib/palette";
import { normalizeHex, resolveThemeColors, type ThemeColor, type ThemeColors } from "#/lib/theme-colors";

const MAIN_COLORS = [
  { color: "accent", label: "Accent" },
  { color: "background", label: "Background" },
  { color: "foreground", label: "Foreground" },
] as const satisfies readonly { color: ThemeColor; label: string }[];
const ADVANCED_COLORS = [
  { color: "sidebar", label: "Sidebar" },
  { color: "muted", label: "Secondary text" },
  { color: "border", label: "Borders" },
] as const satisfies readonly { color: ThemeColor; label: string }[];
const NO_COLORS: ThemeColors = {};

function ColorRow({ label, value, onChange }: { label: string; value: string; onChange: (hex: string) => void }) {
  const [draft, setDraft] = useState<string>();
  const commit = () => {
    const hex = draft === undefined ? undefined : normalizeHex(draft);
    if (hex && hex !== value) onChange(hex);
    setDraft(undefined);
  };

  return (
    <SettingsRow label={label}>
      <input
        type="color"
        aria-label={`${label} color`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="size-6 cursor-pointer appearance-none overflow-hidden rounded-md border border-border/80 bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&::-moz-color-swatch]:border-0 [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0"
      />
      <input
        type="text"
        aria-label={`${label} hex`}
        spellCheck={false}
        value={draft ?? value}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
        className="h-8 w-24 rounded-md border border-border/80 bg-transparent px-2.5 font-mono text-xs text-foreground outline-none focus:border-foreground/25"
      />
    </SettingsRow>
  );
}

export function ThemeColorSettings() {
  const palette = usePalette();
  const { resolvedTheme } = useTheme();
  const { colors } = useAppearance();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const mode = resolvedTheme === "light" ? "light" : "dark";
  const custom = colors[palette]?.[mode] ?? NO_COLORS;
  const resolved = resolveThemeColors(palette, mode, custom);
  const paletteLabel = PALETTES.find((option) => option.id === palette)?.label;
  const rows = (options: typeof MAIN_COLORS | typeof ADVANCED_COLORS) => options.map(({ color, label }) => (
    <ColorRow
      key={color}
      label={label}
      value={resolved[color]}
      onChange={(hex) => setThemeColors(palette, mode, { ...custom, [color]: hex })}
    />
  ));

  return (
    <div className="flex flex-col gap-2.5">
      <SettingsSection
        title="Colors"
        description={`Your own colors for ${paletteLabel} in ${mode} mode.`}
        action={Object.keys(custom).length > 0 ? (
          <button
            type="button"
            onClick={() => setThemeColors(palette, mode, {})}
            className="rounded-sm text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            Reset
          </button>
        ) : null}
      >
        {rows(MAIN_COLORS)}
        {advancedOpen ? rows(ADVANCED_COLORS) : null}
      </SettingsSection>
      <button
        type="button"
        aria-expanded={advancedOpen}
        onClick={() => setAdvancedOpen((open) => !open)}
        className="inline-flex items-center gap-1 self-start rounded-sm text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        Advanced colors
        <ChevronRight className={cn("size-3.5 transition-transform", advancedOpen && "rotate-90")} aria-hidden="true" />
      </button>
    </div>
  );
}
