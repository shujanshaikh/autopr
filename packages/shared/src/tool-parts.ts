import { Predicate, Schema } from "effect";

/** e.g. tool-read → read; dynamic-tool + name → name */
export function toolSlugFromPart(type: string, toolName?: string): string {
  if (type === "dynamic-tool" && toolName) return toolName;
  const parts = type.split("-");
  if (parts[0] === "tool" && parts.length > 1) return parts.slice(1).join("-");
  return parts.slice(1).join("-") || type;
}

/** Tools that get their own expandable row; everything else is exploration. */
const PRIMARY_TOOL_SLUGS = new Set(["edit", "write", "bash", "computer"]);

export function isExploreTool(type: string, toolName?: string): boolean {
  return !PRIMARY_TOOL_SLUGS.has(toolSlugFromPart(type, toolName));
}

export function pathBasename(path: string): string {
  const trimmed = path.replace(/\/+$/, "") || path;
  const index = trimmed.lastIndexOf("/");
  return (index === -1 ? trimmed : trimmed.slice(index + 1)) || "/";
}

/** Keeps long directories readable: the last two segments only. */
export function shortDirectory(dir: string): string {
  const segments = dir.replace(/\\/g, "/").split("/").filter(Boolean);
  return segments.length <= 2 ? segments.join("/") : segments.slice(-2).join("/");
}

export function displayToolLabel(slug: string): string {
  if (slug === "find") return "Glob";
  if (!slug) return "Tool";
  return slug.charAt(0).toUpperCase() + slug.slice(1);
}

export function bashCommandFromInput(input: unknown): string {
  return Predicate.isObject(input) && Predicate.isString(input.command) ? input.command.trim() : "";
}

/** What a shell command does, e.g. "Run tests", for its header. */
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

/** The secondary header line a tool's input reads as, e.g. a file name or `pattern=…`. */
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
    case "computer":
    case "sandboxInfo":
      return "";
    default:
      return isShallowDisplayable(input)
        ? shallowEntries(input).map(([key, value]) => `${key}=${formatPrimitive(value)}`).join(" ")
        : "";
  }
}

/** The `{ content, details }` output Autopr's file and shell tools return. */
export const ContentDetailsOutput = Schema.Struct({
  content: Schema.String,
  details: Schema.Record(Schema.String, Schema.Unknown),
});

export const isContentDetailsOutput = Schema.is(ContentDetailsOutput);

/** The file diff an edit/write tool result carries in `output.details.diff`. */
export const ToolDiffPayload = Schema.Struct({
  renderer: Schema.Literal("pierre"),
  patch: Schema.optionalKey(Schema.String),
  patchOmitted: Schema.optionalKey(Schema.Boolean),
  fileName: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Literals(["added", "deleted", "modified"])),
  oldContent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  newContent: Schema.optionalKey(Schema.String),
  /** True when the patch shows only the changed chunk, not the whole file. */
  truncated: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter((diff) => diff.patch !== undefined || diff.newContent !== undefined, {
    expected: "a patch or the new content",
  }),
);

export type ToolDiffPayload = typeof ToolDiffPayload.Type;

export const isToolDiffPayload = Schema.is(ToolDiffPayload);
