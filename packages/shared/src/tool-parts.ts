import { isRecord } from "./is-record";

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
  return isRecord(input) && typeof input.command === "string" ? input.command.trim() : "";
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
  if (!isRecord(input)) return "";
  switch (slug) {
    case "read":
    case "write":
    case "edit":
      return typeof input.path === "string" ? pathBasename(input.path) : "";
    case "ls":
      if (typeof input.path !== "string" || input.path === "" || input.path === ".") return ".";
      return pathBasename(input.path) || input.path;
    case "grep":
    case "find": {
      const bits: string[] = [];
      if (typeof input.path === "string") bits.push(input.path);
      if (typeof input.pattern === "string") bits.push(`pattern=${input.pattern}`);
      if (slug === "grep" && typeof input.glob === "string") bits.push(`include=${input.glob}`);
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

export function isContentDetailsOutput(
  value: unknown,
): value is { content: string; details: Record<string, unknown> } {
  return isRecord(value) && typeof value.content === "string" && isRecord(value.details);
}

/** The file diff an edit/write tool result carries in `output.details.diff`. */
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

export function isToolDiffPayload(value: unknown): value is ToolDiffPayload {
  if (!isRecord(value) || value.renderer !== "pierre") return false;
  if ("patch" in value && typeof value.patch !== "string") return false;
  if ("patchOmitted" in value && typeof value.patchOmitted !== "boolean") return false;
  if (!("patch" in value) && typeof value.newContent !== "string") return false;
  if ("newContent" in value && typeof value.newContent !== "string") return false;
  if ("oldContent" in value && value.oldContent !== null && typeof value.oldContent !== "string") return false;
  if (
    "status" in value
    && value.status !== "added"
    && value.status !== "deleted"
    && value.status !== "modified"
  ) {
    return false;
  }
  if ("fileName" in value && typeof value.fileName !== "string") return false;
  if ("truncated" in value && typeof value.truncated !== "boolean") return false;
  return true;
}
