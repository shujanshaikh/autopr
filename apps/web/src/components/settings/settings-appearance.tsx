import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { cn } from "@autopr/ui/lib/utils";
import { ChevronDown } from "@autopr/ui/components/icons";
import { useTheme } from "next-themes";
import type { ComponentProps } from "react";

import { PierreDiffView, usePierreDiffPreferences } from "#/components/ai-elements/pierre-diff-view";
import { SettingsRow, SettingsSection } from "#/components/settings/settings-section";
import { SettingsSelect } from "#/components/settings/settings-select";
import { ThemeColorSettings } from "#/components/settings/settings-theme-colors";
import { WallpaperSettings } from "#/components/settings/settings-wallpapers";
import { TileRadio } from "#/components/settings/tile-radio";
import { DIFF_COLORS, MARKDOWN_VIEWS, TEXT_SIZES, updateAppearance, useAppearance } from "#/lib/appearance";
import { PALETTES, setPalette, usePalette } from "#/lib/palette";
import { PULL_REQUEST_FILE_KINDS } from "#/lib/pull-request-file-kind";

const MODE_OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;
const DIFF_STYLES = [
  { value: "unified", label: "Unified" },
  { value: "split", label: "Split" },
] as const;

const SAMPLE_PATCH = `diff --git a/src/add.ts b/src/add.ts
--- a/src/add.ts
+++ b/src/add.ts
@@ -1,3 +1,3 @@
 export function add(a: number, b: number) {
-  return a - b;
+  return a + b;
 }
`;

function PalettePreview({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      aria-hidden="true"
      className={cn("relative block aspect-[3/2] w-full overflow-hidden bg-(--p-sidebar)", className)}
      {...props}
    >
      <span className="absolute top-[11%] left-[6%] h-[7%] w-[11%] rounded-full bg-(--p-border)" />
      <span className="absolute top-[11%] right-0 bottom-0 left-[24%] rounded-tl-md border-t border-l border-(--p-border) bg-(--p-panel)">
        <span className="absolute top-[16%] left-[10%] h-[5%] w-[46%] rounded-full bg-(--p-fg) opacity-70" />
        <span className="absolute top-[29%] left-[10%] h-[5%] w-[30%] rounded-full bg-(--p-muted) opacity-70" />
        <span className="absolute right-[8%] bottom-[14%] left-[10%] h-[26%] rounded-md border border-(--p-border) bg-(--p-bg)">
          <span className="absolute top-1/2 right-[7%] size-1.5 -translate-y-1/2 rounded-full bg-(--p-primary)" />
        </span>
      </span>
    </span>
  );
}

function ThemeSettings() {
  const { theme, setTheme } = useTheme();
  const palette = usePalette();
  const mode = theme ?? "dark";

  return (
    <>
      <SettingsSection title="Mode">
        <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
          <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
            Follow your system, or keep Autopr light or dark.
          </p>
          <div role="radiogroup" aria-label="Mode" className="flex gap-2.5">
            {MODE_OPTIONS.map((option) => (
              <TileRadio
                key={option.value}
                name="mode"
                label={option.label}
                checked={mode === option.value}
                onSelect={() => setTheme(option.value)}
                className="w-16"
              >
                <PalettePreview className={option.value === "dark" ? "palette-dark" : "palette-light"} />
                {option.value === "system" ? (
                  <PalettePreview className="palette-dark absolute inset-0 [clip-path:inset(0_0_0_50%)]" />
                ) : null}
              </TileRadio>
            ))}
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title="Theme" description="Each theme has a light and a dark version that follows your mode.">
        <div role="radiogroup" aria-label="Theme" className="grid grid-cols-3 gap-x-3 gap-y-4 p-4 sm:grid-cols-5">
          {PALETTES.map((option) => (
            <TileRadio
              key={option.id}
              name="palette"
              label={option.label}
              checked={palette === option.id}
              onSelect={() => setPalette(option.id)}
            >
              <PalettePreview data-palette={option.id} />
            </TileRadio>
          ))}
        </div>
      </SettingsSection>
    </>
  );
}

function ChatSettings() {
  const { chatTextSize } = useAppearance();
  return (
    <SettingsSection title="Chat">
      <SettingsRow label="Chat text size" description="Text size in messages, their code blocks, and the message box.">
        <SettingsSelect
          label="Chat text size"
          value={chatTextSize}
          options={TEXT_SIZES}
          onChange={(size) => updateAppearance({ chatTextSize: size })}
        />
      </SettingsRow>
      <p className="px-4 py-3 text-[length:calc(14px*var(--chat-text-scale))] leading-[1.7] text-foreground/85">
        I fixed the sign in test and opened a pull request.
      </p>
    </SettingsSection>
  );
}

function CodeSettings() {
  const { codeTextSize, diffColors, markdownView, hiddenPullRequestFiles } = useAppearance();
  const { diffStyle, lineDiffType, setDiffStyle } = usePierreDiffPreferences();
  const hiddenLabels = PULL_REQUEST_FILE_KINDS
    .filter(({ value }) => hiddenPullRequestFiles.includes(value))
    .map(({ label }) => label);

  return (
    <SettingsSection title="Code">
      <SettingsRow label="Code text size" description="Text size in diffs, files, and the terminal.">
        <SettingsSelect
          label="Code text size"
          value={codeTextSize}
          options={TEXT_SIZES}
          onChange={(size) => updateAppearance({ codeTextSize: size })}
        />
      </SettingsRow>
      <SettingsRow label="Diff view" description="How code changes are laid out in threads and pull requests.">
        <SettingsSelect label="Diff view" value={diffStyle} options={DIFF_STYLES} onChange={setDiffStyle} />
      </SettingsRow>
      <SettingsRow label="Diff colors" description="Blue/orange is easier to tell apart with red-green color blindness.">
        <SettingsSelect
          label="Diff colors"
          value={diffColors}
          options={DIFF_COLORS}
          onChange={(colors) => updateAppearance({ diffColors: colors })}
        />
      </SettingsRow>
      <SettingsRow label="Markdown view" description="How markdown files open in a thread's Files tab.">
        <SettingsSelect
          label="Markdown view"
          value={markdownView}
          options={MARKDOWN_VIEWS}
          onChange={(view) => updateAppearance({ markdownView: view })}
        />
      </SettingsRow>
      <SettingsRow label="Hidden in pull requests" description="Collapsed in the code view and left out of its line count.">
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label="Hidden in pull requests"
            className="inline-flex h-8 min-w-32 items-center justify-between gap-1.5 rounded-md border border-border/80 pr-2 pl-3 text-xs text-foreground outline-none transition-colors hover:bg-foreground/[0.05] focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            {hiddenLabels.join(", ") || "None"}
            <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            {PULL_REQUEST_FILE_KINDS.map(({ value, label }) => (
              <DropdownMenuCheckboxItem
                key={value}
                checked={hiddenPullRequestFiles.includes(value)}
                onCheckedChange={(checked) => updateAppearance({
                  hiddenPullRequestFiles: checked
                    ? [...hiddenPullRequestFiles, value]
                    : hiddenPullRequestFiles.filter((kind) => kind !== value),
                })}
                className="text-[13px]"
              >
                {label}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </SettingsRow>
      <PierreDiffView patch={SAMPLE_PATCH} fileName="src/add.ts" diffStyle={diffStyle} lineDiffType={lineDiffType} />
    </SettingsSection>
  );
}

export function SettingsAppearance() {
  return (
    <div className="flex flex-col gap-8">
      <ThemeSettings />
      <ThemeColorSettings />
      <WallpaperSettings />
      <ChatSettings />
      <CodeSettings />
    </div>
  );
}
