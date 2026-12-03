import { pathBasename } from "@autopr/shared/tool-parts";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import type { BundledLanguage } from "shiki";


export type ToolPart = ToolUIPart | DynamicToolUIPart;

export const PLAIN_TEXT_LANG = "text" as BundledLanguage;

const LANGUAGE_BY_EXTENSION: Record<string, BundledLanguage> = {
  bash: "bash",
  c: "c",
  cc: "cpp",
  cjs: "javascript",
  cpp: "cpp",
  cs: "csharp",
  css: "css",
  cts: "typescript",
  cxx: "cpp",
  dockerfile: "dockerfile",
  env: "dotenv",
  fish: "fish",
  go: "go",
  h: "c",
  hpp: "cpp",
  html: "html",
  java: "java",
  js: "javascript",
  json: "json",
  jsonc: "jsonc",
  jsx: "jsx",
  kt: "kotlin",
  kts: "kotlin",
  md: "markdown",
  mdx: "mdx",
  mjs: "javascript",
  mts: "typescript",
  php: "php",
  py: "python",
  rb: "ruby",
  rs: "rust",
  scss: "scss",
  sh: "bash",
  sql: "sql",
  swift: "swift",
  toml: "toml",
  ts: "typescript",
  tsx: "tsx",
  yaml: "yaml",
  yml: "yaml",
  zsh: "zsh",
};

function languageFromPath(path: unknown): BundledLanguage {
  if (typeof path !== "string") {
    return PLAIN_TEXT_LANG;
  }

  const basename = pathBasename(path).toLowerCase();
  if (basename === ".env" || basename.startsWith(".env.")) {
    return "dotenv";
  }
  if (basename === "dockerfile" || basename.startsWith("dockerfile.")) {
    return "dockerfile";
  }

  if (basename === "makefile") {
    return "makefile";
  }

  const extension = basename.includes(".") ? basename.slice(basename.lastIndexOf(".") + 1) : "";
  return LANGUAGE_BY_EXTENSION[extension] ?? PLAIN_TEXT_LANG;
}

function languageFromCode(code: string): BundledLanguage {
  const trimmed = code.trimStart();
  if (!trimmed) {
    return PLAIN_TEXT_LANG;
  }

  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? "";
  if (/^#!.*\b(?:bash|sh|zsh)\b/.test(firstLine)) {
    return "bash";
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return "json";
  }
  if (/^</.test(trimmed) && /<\/?[a-z][\s>/]/i.test(trimmed)) {
    return "html";
  }
  if (
    /\b(?:export|import)\s+(?:type\s+)?[\w{*]/.test(trimmed) ||
    /\b(?:const|let|interface|type)\s+\w/.test(trimmed)
  ) {
    return "typescript";
  }
  if (/^[\w.-]+:\s+\S/m.test(trimmed) && !/[;{}]/.test(trimmed.slice(0, 500))) {
    return "yaml";
  }

  return PLAIN_TEXT_LANG;
}

export function languageFromPathOrCode(path: unknown, code: string): BundledLanguage {
  const pathLanguage = languageFromPath(path);
  return pathLanguage === PLAIN_TEXT_LANG ? languageFromCode(code) : pathLanguage;
}
