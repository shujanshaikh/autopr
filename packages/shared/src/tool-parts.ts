import { Predicate, Schema } from "effect";

import type { CrewToolName } from "./agent-contract";

export function toolSlugFromPart(type: string, toolName?: string): string {
  if (type === "dynamic-tool" && toolName) return toolName;
  const parts = type.split("-");
  if (parts[0] === "tool" && parts.length > 1) return parts.slice(1).join("-");
  return parts.slice(1).join("-") || type;
}

export const PLAN_TOOL_NAME = "plan";

const PRIMARY_TOOL_SLUGS = new Set(["edit", "write", "bash", "computer", PLAN_TOOL_NAME]);

export function isExploreTool(type: string, toolName?: string): boolean {
  return !PRIMARY_TOOL_SLUGS.has(toolSlugFromPart(type, toolName));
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

const CREW_TOOL_LABELS: Record<string, string> = {
  crew_list: "Crew",
  crew_start: "Start crew thread",
  crew_message: "Message crew thread",
  crew_read: "Read crew thread",
  crew_add: "Add to crew",
  crew_release: "Release crew thread",
  crew_open_pr: "Open crew pull request",
} satisfies Record<CrewToolName, string>;

export function displayToolLabel(slug: string): string {
  if (slug === "find") return "Glob";
  if (slug === "thread_read") return "Read thread";
  if (slug === "execute") return "Run code";
  if (slug.startsWith("automation_")) return `${slug.slice("automation_".length).replace(/^./, (first) => first.toUpperCase())} automation`;
  if (!slug) return "Tool";
  const crewLabel = CREW_TOOL_LABELS[slug];
  if (crewLabel) return crewLabel;
  return slug.charAt(0).toUpperCase() + slug.slice(1);
}

export function bashCommandFromInput(input: unknown): string {
  return Predicate.isObject(input) && Predicate.isString(input.command) ? input.command.trim() : "";
}

export function bashHeaderLabel(input: unknown): string {
  const normalized = bashCommandFromInput(input).replace(/\s+/g, " ").trim();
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

export function fileOperationLabel(slug: "edit" | "write", streaming: boolean, failed: boolean): string {
  if (slug === "write") {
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
    case "read":
    case "write":
    case "edit":
      return Predicate.isString(input.path) ? pathBasename(input.path) : "";
    case "ls":
      if (!Predicate.isString(input.path) || input.path === "" || input.path === ".") return ".";
      return pathBasename(input.path) || input.path;
    case "grep":
    case "find": {
      const bits: string[] = [];
      if (Predicate.isString(input.path)) bits.push(input.path);
      if (Predicate.isString(input.pattern)) bits.push(`pattern=${input.pattern}`);
      if (slug === "grep" && Predicate.isString(input.glob)) bits.push(`include=${input.glob}`);
      return bits.join(" ");
    }
    case "bash":
      return bashCommandFromInput(input).replace(/\s+/g, " ").trim();
    case PLAN_TOOL_NAME:
      return Predicate.isString(input.goal) ? input.goal : "";
    case "computer":
    case "sandboxInfo":
    case "thread_read":
      return "";
    case "execute":
      return Predicate.isString(input.code) ? input.code.trim().split("\n", 1)[0] ?? "" : "";
    case "automation_create":
      return Predicate.isString(input.name) ? input.name : "";
    case "automation_list":
    case "automation_pause":
    case "automation_resume":
    case "automation_delete":
      return "";
    case "sub-agent":
      return Predicate.isString(input.description) ? input.description : "";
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

export const ContentDetailsOutput = Schema.Struct({
  content: Schema.String,
  details: Schema.Record(Schema.String, Schema.Unknown),
});

export const isContentDetailsOutput = Schema.is(ContentDetailsOutput);

export const ToolDiffPayload = Schema.Struct({
  renderer: Schema.Literal("pierre"),
  patch: Schema.optionalKey(Schema.String),
  patchOmitted: Schema.optionalKey(Schema.Boolean),
  fileName: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Literals(["added", "deleted", "modified"])),
  oldContent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  newContent: Schema.optionalKey(Schema.String),
  truncated: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter((diff) => diff.patch !== undefined || diff.newContent !== undefined, {
    expected: "a patch or the new content",
  }),
);

export type ToolDiffPayload = typeof ToolDiffPayload.Type;

export const isToolDiffPayload = Schema.is(ToolDiffPayload);
