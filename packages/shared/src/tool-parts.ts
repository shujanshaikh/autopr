import { Predicate } from "effect";

import type { AgentToolName, CrewToolName, SubagentToolName } from "./agent-contract";

export function toolSlugFromPart(type: string, toolName?: string): string {
  if (type === "dynamic-tool" && toolName) return toolName;
  const parts = type.split("-");
  if (parts[0] === "tool" && parts.length > 1) return parts.slice(1).join("-");
  return parts.slice(1).join("-") || type;
}

export type ToolKind = "command" | "file" | "other";

const TOOL_KINDS: Record<string, ToolKind> = {
  run: "command",
  write_file: "file",
  edit_file: "file",
  apply_patch: "file",
} satisfies Partial<Record<AgentToolName, ToolKind>>;

export function toolKind(slug: string): ToolKind {
  return Object.hasOwn(TOOL_KINDS, slug) ? TOOL_KINDS[slug]! : "other";
}

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "list_files",
  "process_logs",
  "thread_read",
  "crew_list",
  "crew_read",
  "subagent_read",
  "subagent_list",
  "subagent_diff",
]);

export function toolCanChangeFiles(slug: string): boolean {
  return !READ_ONLY_TOOLS.has(slug);
}

export function pathBasename(path: string): string {
  const trimmed = path.replace(/\/+$/, "") || path;
  const index = trimmed.lastIndexOf("/");
  return (index === -1 ? trimmed : trimmed.slice(index + 1)) || "/";
}

export function shortDirectory(dir: string): string {
  const segments = dir.replace(/\\/g, "/").split("/").filter(Boolean);
  return segments.length <= 2 ? segments.join("/") : segments.slice(-2).join("/");
}

const TOOL_LABELS: Record<string, string> = {
  read_file: "Read",
  start_process: "Start process",
  process_logs: "Process logs",
  stop_process: "Stop process",
  crew_list: "Crew",
  crew_start: "Start crew thread",
  crew_message: "Message crew thread",
  crew_read: "Read crew thread",
  crew_add: "Add to crew",
  crew_release: "Release crew thread",
  crew_open_pr: "Open crew pull request",
  subagent_draft: "Draft subagent",
  subagent_start: "Start subagent",
  subagent_message: "Message subagent",
  subagent_read: "Read subagent",
  subagent_list: "Subagents",
  subagent_stop: "Stop subagent",
  subagent_diff: "Subagent diff",
  subagent_open_pr: "Open subagent pull request",
} satisfies Partial<Record<AgentToolName, string>> & Record<CrewToolName | SubagentToolName, string>;

export function displayToolLabel(slug: string): string {
  if (slug === "thread_read") return "Read thread";
  if (!slug) return "Tool";
  const label = TOOL_LABELS[slug];
  if (label) return label;
  return slug.charAt(0).toUpperCase() + slug.slice(1);
}

export function commandFromInput(input: unknown): string {
  return Predicate.isObject(input) && Predicate.isString(input.command) ? input.command.trim() : "";
}

export function commandLabel(input: unknown): string {
  const normalized = commandFromInput(input).replace(/\s+/g, " ").trim();
  if (!normalized) return "Run shell command";
  if (/\b(vite|dev)\b/.test(normalized) && /\b(run|npm|pnpm|bun|yarn)\b/.test(normalized)) {
    return "Start dev server";
  }
  if (/\bcheck-types\b/.test(normalized)) return "Run typecheck";
  if (/\b(test|vitest|jest|playwright)\b/.test(normalized)) return "Run tests";
  if (/^(cat|sed|nl|tail|head)\b/.test(normalized)) return "Read file";
  if (/^(rg|grep|find)\b/.test(normalized)) return "Search files";
  if (/^(ls|pwd|git status)\b/.test(normalized)) return "Inspect workspace";
  return "Run shell command";
}

export function fileOperationLabel(created: boolean, streaming: boolean, failed: boolean): string {
  if (created) {
    if (streaming) return "Writing";
    return failed ? "Write failed" : "Created";
  }
  if (streaming) return "Editing";
  return failed ? "Edit failed" : "Edited";
}

export function formatPrimitive(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function shallowEntries(data: Record<string, unknown>): [string, unknown][] {
  return Object.entries(data).filter(([, value]) => value !== undefined);
}

export function isShallowDisplayable(data: Record<string, unknown>): boolean {
  return shallowEntries(data).every(([, value]) => {
    if (value === null) return true;
    const type = typeof value;
    return type === "string" || type === "number" || type === "boolean";
  });
}

export function formatToolSummaryLine(slug: string, input: unknown): string {
  if (!Predicate.isObject(input)) return "";
  switch (slug) {
    case "read_file":
      return Predicate.isString(input.path) ? pathBasename(input.path) : "";
    case "run":
      return commandFromInput(input).replace(/\s+/g, " ").trim();
    case "thread_read":
      return "";
    case "subagent_draft":
      return Predicate.isString(input.title) ? input.title : "";
    case "subagent_start":
    case "subagent_read":
    case "subagent_stop":
    case "subagent_diff":
    case "subagent_open_pr":
      return Predicate.isString(input.subagent) ? `Subagent ${input.subagent}` : "";
    case "subagent_message":
      return [
        Predicate.isString(input.subagent) ? `Subagent ${input.subagent}` : "",
        Predicate.isString(input.message) ? input.message.replace(/\s+/g, " ").trim().slice(0, 120) : "",
      ].filter(Boolean).join(": ");
    case "subagent_list":
      return "";
    case "crew_start":
      return Predicate.isString(input.title) ? input.title : "";
    case "crew_message":
      return Predicate.isString(input.message) ? input.message.replace(/\s+/g, " ").trim().slice(0, 120) : "";
    case "crew_list":
    case "crew_read":
    case "crew_add":
    case "crew_release":
    case "crew_open_pr":
      return "";
    default:
      return isShallowDisplayable(input)
        ? shallowEntries(input).map(([key, value]) => `${key}=${formatPrimitive(value)}`).join(" ")
        : "";
  }
}

export type ContentDetailsOutput = {
  readonly content: string;
  readonly details: { readonly [key: string]: unknown };
};

export function isContentDetailsOutput(value: unknown): value is ContentDetailsOutput {
  return Predicate.isObject(value) && Predicate.isString(value.content) && Predicate.isObject(value.details);
}

export type ToolDiffPayload = {
  readonly renderer: "pierre";
  readonly patch?: string;
  readonly patchOmitted?: boolean;
  readonly fileName?: string;
  readonly status?: "added" | "deleted" | "modified";
  readonly oldContent?: string | null;
  readonly newContent?: string;
  readonly truncated?: boolean;
};

const DIFF_STATUSES: ReadonlySet<unknown> = new Set(["added", "deleted", "modified"]);

const optionalKey = (
  value: { readonly [key: string]: unknown },
  key: string,
  check: (field: unknown) => boolean,
) => !(key in value) || check(value[key]);

export function isToolDiffPayload(value: unknown): value is ToolDiffPayload {
  return Predicate.isObject(value)
    && value.renderer === "pierre"
    && optionalKey(value, "patch", Predicate.isString)
    && optionalKey(value, "patchOmitted", Predicate.isBoolean)
    && optionalKey(value, "fileName", Predicate.isString)
    && optionalKey(value, "status", (status) => DIFF_STATUSES.has(status))
    && optionalKey(value, "oldContent", (content) => content === null || Predicate.isString(content))
    && optionalKey(value, "newContent", Predicate.isString)
    && optionalKey(value, "truncated", Predicate.isBoolean)
    && (value.patch !== undefined || value.newContent !== undefined);
}
