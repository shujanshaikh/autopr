import type { DynamicToolUIPart, ToolUIPart } from "ai";
import type { BundledLanguage } from "shiki";

import {
  computerContentOutputToContentDetails,
  isDemoRecordingMetadata,
  type DemoRecordingMetadata,
} from "#/lib/chat-messages";
import { isRecord } from "#/lib/is-record";

export type ToolPart = ToolUIPart | DynamicToolUIPart;

export const PLAIN_TEXT_LANG = "text" as BundledLanguage;

const LANGUAGE_BY_BASENAME: Record<string, BundledLanguage> = {
  ".env": "dotenv",
  "dockerfile": "dockerfile",
  "makefile": "makefile",
};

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

/** e.g. tool-read → read; dynamic-tool + name → name */
export function toolSlugFromPart(type: string, toolName?: string): string {
  if (type === "dynamic-tool" && toolName) {
    return toolName;
  }
  const parts = type.split("-");
  if (parts[0] === "tool" && parts.length > 1) {
    return parts.slice(1).join("-");
  }
  return parts.slice(1).join("-") || type;
}

/** Primary tools that get full expandable rendering */
const PRIMARY_TOOL_SLUGS = new Set(["edit", "write", "bash", "computer"]);

/** Returns true if the tool is an "explore" tool (read-only, search, etc.) */
export function isExploreTool(type: string, toolName?: string): boolean {
  const slug = toolSlugFromPart(type, toolName);
  return !PRIMARY_TOOL_SLUGS.has(slug);
}

export function pathBasename(path: string): string {
  const t = path.replace(/\/+$/, "") || path;
  const i = t.lastIndexOf("/");
  const n = i === -1 ? t : t.slice(i + 1);
  return n || "/";
}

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

  const basenameLanguage = LANGUAGE_BY_BASENAME[basename];
  if (basenameLanguage) {
    return basenameLanguage;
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

export function isContentDetailsOutput(
  v: unknown
): v is { content: string; details: Record<string, unknown> } {
  return isRecord(v) && typeof v.content === "string" && isRecord(v.details);
}

function computerActionTypes(input: unknown): string[] {
  if (!isRecord(input)) {
    return [];
  }

  const actionTypes: string[] = [];

  if (Array.isArray(input.actions)) {
    for (const action of input.actions) {
      if (isRecord(action) && typeof action.type === "string") {
        actionTypes.push(action.type);
      }
    }
  }

  if (typeof input.action === "string") {
    actionTypes.push(input.action);
  }

  if (typeof input.type === "string") {
    actionTypes.push(input.type);
  }

  return actionTypes;
}

function outputHasDemoRecording(output: unknown): boolean {
  const contentDetails = computerContentOutputToContentDetails(output);
  const details = contentDetails?.details ?? (isContentDetailsOutput(output) ? output.details : null);

  if (!details) {
    return false;
  }

  return demoRecordingsFromDetails(details).length > 0;
}

export function isComputerRecordingTool(
  input: unknown,
  output: unknown,
  state: ToolPart["state"],
): boolean {
  const actionTypes = computerActionTypes(input);
  const startsRecording = actionTypes.includes("start_recording");
  const stopsRecording = actionTypes.includes("stop_recording");

  if (startsRecording && !stopsRecording) {
    return state !== "output-available";
  }

  return (
    stopsRecording ||
    outputHasDemoRecording(output)
  );
}

export function computerRecordingLabel(input: unknown, output: unknown, state: ToolPart["state"]): string {
  const actionTypes = computerActionTypes(input);
  const startsRecording = actionTypes.includes("start_recording");
  const stopsRecording = actionTypes.includes("stop_recording");

  if (
    state === "output-available" &&
    (stopsRecording || (!startsRecording && outputHasDemoRecording(output)))
  ) {
    return "Screen recorded";
  }

  return "Screen recording";
}

export function demoRecordingsFromDetails(details: Record<string, unknown>) {
  const recordings: DemoRecordingMetadata[] = [];
  const seenRecordingIds = new Set<string>();

  const addRecording = (recording: DemoRecordingMetadata) => {
    if (seenRecordingIds.has(recording.id)) {
      return;
    }

    seenRecordingIds.add(recording.id);
    recordings.push(recording);
  };

  if (isDemoRecordingMetadata(details.recording)) {
    addRecording(details.recording);
  }

  if (Array.isArray(details.recordings)) {
    for (const recording of details.recordings) {
      if (isDemoRecordingMetadata(recording)) {
        addRecording(recording);
      }
    }
  }

  return recordings;
}

export type ToolDiffPayload = {
  renderer: "pierre";
  patch?: string;
  patchOmitted?: boolean;
  fileName?: string;
  status?: "added" | "deleted" | "modified";
  oldContent?: string | null;
  newContent?: string;
  /** True when the patch shows only the changed chunk, not the whole file. */
  truncated?: boolean;
};

export function isToolDiffPayload(v: unknown): v is ToolDiffPayload {
  if (!isRecord(v)) {
    return false;
  }

  if (v.renderer !== "pierre") {
    return false;
  }

  if ("patch" in v && typeof v.patch !== "string") {
    return false;
  }

  if ("patchOmitted" in v && typeof v.patchOmitted !== "boolean") {
    return false;
  }

  if (!("patch" in v) && typeof v.newContent !== "string") {
    return false;
  }

  if ("newContent" in v && typeof v.newContent !== "string") {
    return false;
  }

  if ("oldContent" in v && v.oldContent !== null && typeof v.oldContent !== "string") {
    return false;
  }

  if ("status" in v && v.status !== "added" && v.status !== "deleted" && v.status !== "modified") {
    return false;
  }

  if ("fileName" in v && typeof v.fileName !== "string") {
    return false;
  }

  if ("truncated" in v && typeof v.truncated !== "boolean") {
    return false;
  }

  return true;
}
