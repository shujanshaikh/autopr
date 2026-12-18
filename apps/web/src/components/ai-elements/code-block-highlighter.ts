import {
  createHighlighterCore,
  type HighlighterCore,
  type LanguageRegistration,
  type ThemedToken,
} from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import githubDark from "shiki/themes/github-dark.mjs";
import githubLight from "shiki/themes/github-light.mjs";

type LanguageLoader = () => Promise<{ default: LanguageRegistration[] }>;

export interface HighlightTokensResult {
  bg?: string;
  fg?: string;
  tokens: ThemedToken[][];
}

const THEMES = {
  dark: "github-dark",
  light: "github-light",
} as const;

const LANGUAGE_ALIASES: Record<string, string> = {
  bash: "shellscript",
  "c#": "csharp",
  "c++": "cpp",
  cc: "cpp",
  cjs: "javascript",
  cs: "csharp",
  cts: "typescript",
  cxx: "cpp",
  dockerfile: "docker",
  env: "dotenv",
  h: "c",
  hpp: "cpp",
  js: "javascript",
  kt: "kotlin",
  kts: "kotlin",
  makefile: "make",
  md: "markdown",
  mjs: "javascript",
  mts: "typescript",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "shellscript",
  shell: "shellscript",
  ts: "typescript",
  yml: "yaml",
  zsh: "shellscript",
};

const COMMON_LANGUAGE_LOADERS: Record<string, LanguageLoader> = {
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  dotenv: () => import("shiki/langs/dotenv.mjs"),
  fish: () => import("shiki/langs/fish.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  make: () => import("shiki/langs/make.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  mdx: () => import("shiki/langs/mdx.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
};

let highlighterInstance: HighlighterCore | null = null;
let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLanguageIds = new Map<string, string>();
const languagePromises = new Map<string, Promise<string>>();

async function initHighlighter(): Promise<HighlighterCore> {
  try {
    const instance = await createHighlighterCore({
      engine: createJavaScriptRegexEngine({ forgiving: true }),
      langs: [],
      themes: [githubLight, githubDark],
    });
    highlighterInstance = instance;
    return instance;
  } catch (error) {
    highlighterPromise = null;
    throw error;
  }
}

function getHighlighter(): Promise<HighlighterCore> {
  if (highlighterInstance) {
    return Promise.resolve(highlighterInstance);
  }
  highlighterPromise ??= initHighlighter();
  return highlighterPromise;
}

function resolveLoadedLanguage(
  highlighter: HighlighterCore,
  normalizedLanguage: string
): string | null {
  const cached = loadedLanguageIds.get(normalizedLanguage);
  if (cached) {
    return cached;
  }
  const canonical = LANGUAGE_ALIASES[normalizedLanguage] ?? normalizedLanguage;
  const loaded = highlighter.getLoadedLanguages();
  if (loaded.includes(canonical)) {
    loadedLanguageIds.set(normalizedLanguage, canonical);
    return canonical;
  }
  if (loaded.includes(normalizedLanguage)) {
    loadedLanguageIds.set(normalizedLanguage, normalizedLanguage);
    return normalizedLanguage;
  }
  return null;
}

async function loadLanguageGrammar(
  highlighter: HighlighterCore,
  normalizedLanguage: string
): Promise<string> {
  try {
    const alreadyLoaded = resolveLoadedLanguage(highlighter, normalizedLanguage);
    if (alreadyLoaded) {
      return alreadyLoaded;
    }

    const canonical = LANGUAGE_ALIASES[normalizedLanguage] ?? normalizedLanguage;
    let loader: LanguageLoader | undefined = Object.hasOwn(
      COMMON_LANGUAGE_LOADERS,
      canonical
    )
      ? COMMON_LANGUAGE_LOADERS[canonical]
      : undefined;
    let targetLang = canonical;

    if (!loader) {
      const { bundledLanguages } = await import("shiki/langs");
      if (Object.hasOwn(bundledLanguages, normalizedLanguage)) {
        loader =
          bundledLanguages[
            normalizedLanguage as keyof typeof bundledLanguages
          ];
        targetLang = normalizedLanguage;
      }
    }

    if (!loader) {
      loadedLanguageIds.set(normalizedLanguage, "text");
      return "text";
    }

    const grammarModule = await loader();
    await highlighter.loadLanguage(grammarModule.default);
    const nextLoaded = highlighter.getLoadedLanguages();
    const resolvedLang = nextLoaded.includes(targetLang)
      ? targetLang
      : nextLoaded.includes(normalizedLanguage)
        ? normalizedLanguage
        : "text";
    loadedLanguageIds.set(normalizedLanguage, resolvedLang);
    return resolvedLang;
  } finally {
    languagePromises.delete(normalizedLanguage);
  }
}

async function ensureLanguage(
  normalizedLanguage: string
): Promise<{ highlighter: HighlighterCore; lang: string }> {
  const highlighter = await getHighlighter();
  const alreadyLoaded = resolveLoadedLanguage(highlighter, normalizedLanguage);
  if (alreadyLoaded) {
    return { highlighter, lang: alreadyLoaded };
  }

  let pending = languagePromises.get(normalizedLanguage);
  if (!pending) {
    pending = loadLanguageGrammar(highlighter, normalizedLanguage);
    languagePromises.set(normalizedLanguage, pending);
  }

  const lang = await pending;
  return { highlighter, lang };
}

export function tokenizeCodeSync(
  code: string,
  normalizedLanguage: string
): HighlightTokensResult | null {
  if (!highlighterInstance) {
    return null;
  }
  const resolvedLang = resolveLoadedLanguage(
    highlighterInstance,
    normalizedLanguage
  );
  if (!resolvedLang) {
    return null;
  }
  return highlighterInstance.codeToTokens(code, {
    lang: resolvedLang,
    themes: THEMES,
  });
}

export async function tokenizeCode(
  code: string,
  normalizedLanguage: string
): Promise<HighlightTokensResult> {
  const { highlighter, lang } = await ensureLanguage(normalizedLanguage);
  return highlighter.codeToTokens(code, {
    lang,
    themes: THEMES,
  });
}
