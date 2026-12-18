import { createContext, use, useMemo, useSyncExternalStore } from "react";
import type { MermaidErrorComponentProps, MermaidOptions } from "streamdown";

type Mix = readonly [token: string, percent: number];

function colorResolver() {
  const probe = document.createElement("span");
  probe.style.display = "none";
  document.body.append(probe);
  const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });

  const resolve = (expression: string) => {
    probe.style.color = expression;
    const computed = getComputedStyle(probe).color;
    if (!canvas) return computed;
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = computed;
    canvas.fillRect(0, 0, 1, 1);
    const [red = 0, green = 0, blue = 0] = canvas.getImageData(0, 0, 1, 1).data;
    return `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  };

  return {
    token: (name: string) => resolve(`var(${name})`),
    mix: ([token, percent]: Mix) => resolve(`color-mix(in oklab, var(${token}) ${percent}%, var(--background))`),
    font: () => getComputedStyle(probe).getPropertyValue("--font-sans").trim(),
    dispose: () => probe.remove(),
  };
}

function mermaidConfig(dark: boolean): NonNullable<MermaidOptions["config"]> {
  const colors = colorResolver();
  const surface = colors.mix(["--muted", 20]);
  const text = colors.token("--foreground");
  const mutedText = colors.token("--muted-foreground");
  const node = colors.mix(["--foreground", dark ? 7 : 4]);
  const group = colors.mix(["--foreground", dark ? 3 : 2]);
  const border = colors.mix(["--foreground", dark ? 24 : 20]);
  const line = colors.mix(["--foreground", dark ? 42 : 38]);
  const accent = colors.mix(["--primary", dark ? 20 : 12]);
  const accentBorder = colors.mix(["--primary", dark ? 70 : 60]);
  const fontFamily = colors.font() || "ui-sans-serif, system-ui, sans-serif";
  colors.dispose();

  return {
    theme: "base",
    look: "classic",
    darkMode: dark,
    fontFamily,
    fontSize: 13,
    flowchart: { curve: "basis", padding: 14, nodeSpacing: 36, rankSpacing: 44, diagramPadding: 4 },
    sequence: { mirrorActors: false, actorMargin: 48, boxMargin: 8, messageMargin: 32, diagramMarginX: 4, diagramMarginY: 4 },
    themeVariables: {
      darkMode: dark,
      background: surface,
      fontFamily,
      fontSize: "13px",
      textColor: text,
      lineColor: line,
      primaryColor: node,
      primaryBorderColor: border,
      primaryTextColor: text,
      secondaryColor: accent,
      secondaryBorderColor: accentBorder,
      secondaryTextColor: text,
      tertiaryColor: group,
      tertiaryBorderColor: border,
      tertiaryTextColor: text,
      mainBkg: node,
      nodeBorder: border,
      nodeTextColor: text,
      clusterBkg: group,
      clusterBorder: border,
      titleColor: mutedText,
      edgeLabelBackground: surface,
      actorBkg: node,
      actorBorder: border,
      actorTextColor: text,
      actorLineColor: border,
      signalColor: line,
      signalTextColor: text,
      labelBoxBkgColor: node,
      labelBoxBorderColor: border,
      labelTextColor: text,
      loopTextColor: mutedText,
      noteBkgColor: accent,
      noteBorderColor: accentBorder,
      noteTextColor: text,
      activationBkgColor: accent,
      activationBorderColor: accentBorder,
    },
  };
}

export const DiagramStreamingContext = createContext(false);

export const MERMAID_FENCE = /(?:`{3,}|~{3,})[ \t]*mermaid(?=\s|$)/im;

function DiagramFallback({ chart }: MermaidErrorComponentProps) {
  if (use(DiagramStreamingContext)) {
    return <div className="flex min-h-24 items-center justify-center text-[12px] text-muted-foreground">Drawing diagram…</div>;
  }
  return (
    <pre className="!m-0 overflow-x-auto !rounded-none !border-0 !bg-transparent !p-3.5 text-left font-mono text-[12px] leading-[1.55] text-foreground/85 sm:text-[13px]">
      {chart}
    </pre>
  );
}

const optionsByTheme = new Map<string, MermaidOptions>();

function subscribeToTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-palette", "data-custom-colors"] });
  return () => observer.disconnect();
}

function currentThemeKey() {
  const root = document.documentElement;
  return `${root.dataset.palette ?? ""}:${root.dataset.customColors ?? ""}:${root.classList.contains("dark") ? "dark" : "light"}`;
}

export function useMermaidOptions(): { themeKey: string; mermaid: MermaidOptions } {
  const themeKey = useSyncExternalStore(subscribeToTheme, currentThemeKey, () => "");
  const mermaid = useMemo(() => {
    if (!themeKey) return { errorComponent: DiagramFallback };
    let options = optionsByTheme.get(themeKey);
    if (!options) {
      options = { errorComponent: DiagramFallback, config: mermaidConfig(themeKey.endsWith(":dark")) };
      optionsByTheme.set(themeKey, options);
    }
    return options;
  }, [themeKey]);
  return { themeKey, mermaid };
}
