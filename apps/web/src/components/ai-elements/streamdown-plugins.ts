import { useEffect, useMemo, useState } from "react";
import type {
  CjkPlugin,
  CodeHighlighterPlugin,
  DiagramPlugin,
  MathPlugin,
  PluginConfig,
} from "streamdown";
import { isChunkLoadError } from "#/lib/stale-chunk-reload";

function keepPlainText(error: unknown) {
  if (!isChunkLoadError(error)) throw error;
}

function lazyModule<T>(load: () => Promise<T>) {
  let promise: Promise<T> | null = null;
  let value: T | null = null;
  return {
    current: () => value,
    load: () => {
      promise ??= load().then(
        (loaded) => (value = loaded),
        (error: unknown) => {
          promise = null;
          throw error;
        }
      );
      return promise;
    },
  };
}

const highlighterModule = lazyModule(() => import("./code-block-highlighter"));
const mathModule = lazyModule(() =>
  import("@streamdown/math").then((module) => module.math)
);
const cjkModule = lazyModule(() =>
  import("@streamdown/cjk").then((module) => module.cjk)
);
const mermaidModule = lazyModule(() =>
  import("@streamdown/mermaid").then((module) => module.mermaid)
);

const code: CodeHighlighterPlugin = {
  name: "shiki",
  type: "code-highlighter",
  getThemes: () => ["github-light", "github-dark"],
  getSupportedLanguages: () => [],
  supportsLanguage: () => false,
  highlight: ({ code: source, language }, callback) => {
    void highlighterModule
      .load()
      .then((highlighter) => highlighter.tokenizeCode(source, language.trim().toLowerCase()))
      .then(callback, keepPlainText);
    return null;
  },
};

const mermaid: DiagramPlugin = {
  name: "mermaid",
  type: "diagram",
  language: "mermaid",
  getMermaid: (config) => ({
    initialize: (nextConfig) => {
      void mermaidModule
        .load()
        .then((plugin) => plugin.getMermaid(config).initialize(nextConfig), keepPlainText);
    },
    render: async (id, source) => {
      const plugin = await mermaidModule.load();
      return plugin.getMermaid(config).render(id, source);
    },
  }),
};

const CJK_TEXT =
  /[ᄀ-ᇿ⺀-鿿ꥠ-꥿가-퟿豈-﫿︰-﹏＀-￯\u{20000}-\u{3ffff}]/u;

function useLoadedWhenNeeded<T>(
  module: ReturnType<typeof lazyModule<T>>,
  needed: boolean
) {
  const [plugin, setPlugin] = useState(module.current);

  useEffect(() => {
    if (needed && !plugin) {
      void module.load().then((loaded) => setPlugin(() => loaded), keepPlainText);
    }
  }, [module, needed, plugin]);

  return plugin ?? module.current();
}

export function useStreamdownPlugins(
  markdown: unknown,
  { diagrams = false }: { diagrams?: boolean } = {}
): { key: string; plugins: PluginConfig } {
  const text = typeof markdown === "string" ? markdown : "";
  const math: MathPlugin | null = useLoadedWhenNeeded(
    mathModule,
    text.includes("$$")
  );
  const cjk: CjkPlugin | null = useLoadedWhenNeeded(
    cjkModule,
    CJK_TEXT.test(text)
  );

  return useMemo(
    () => ({
      key: `${math ? "math" : ""}:${cjk ? "cjk" : ""}`,
      plugins: {
        code,
        ...(math ? { math } : {}),
        ...(cjk ? { cjk } : {}),
        ...(diagrams ? { mermaid } : {}),
      },
    }),
    [math, cjk, diagrams]
  );
}
