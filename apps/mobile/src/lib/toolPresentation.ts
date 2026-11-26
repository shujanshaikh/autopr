import {
  bashHeaderLabel,
  displayToolLabel,
  fileOperationLabel,
  formatToolSummaryLine,
  isExploreTool,
  pathBasename,
  shortDirectory as shortDirectoryOf,
  toolSlugFromPart,
} from "@autopr/shared/tool-parts";

export type ToolHeader = {
  /** Bare tool slug, e.g. "edit". */
  slug: string;
  /** Leading label: an action for file edits, otherwise the tool name. */
  label: string;
  /** Secondary line derived from the tool input. */
  summary: string;
  /** File the tool acted on, when it names one. */
  path?: string;
  /** Read-only tools collapse into a single "Explored" group. */
  explore: boolean;
};

/** The last two directories above a file; takes the file path, not its directory. */
export function shortDirectory(filePath: string) {
  return shortDirectoryOf(filePath.replace(/\\/g, "/").split("/").filter(Boolean).slice(0, -1).join("/"));
}

/** Unlike the web header, a shell command keeps the command as its summary line. */
export function toolHeader({
  type,
  toolName,
  input,
  streaming,
  failed,
}: {
  type: string;
  toolName?: string;
  input: unknown;
  streaming: boolean;
  failed: boolean;
}): ToolHeader {
  const slug = toolSlugFromPart(type, toolName);
  const path = typeof input === "object" && input !== null && "path" in input && typeof input.path === "string"
    ? input.path
    : undefined;

  if (slug === "edit" || slug === "write") {
    return {
      slug,
      label: fileOperationLabel(slug, streaming, failed),
      summary: path ? pathBasename(path) : "",
      path,
      explore: false,
    };
  }

  if (slug === "bash") {
    return { slug, label: bashHeaderLabel(input), summary: formatToolSummaryLine(slug, input), explore: false };
  }

  return {
    slug,
    label: slug === "computer" ? "Screen recording" : displayToolLabel(slug),
    summary: formatToolSummaryLine(slug, input),
    path,
    explore: isExploreTool(type, toolName),
  };
}

/** "Explored" group subtitle: the distinct tools it collapsed, in order. */
export function exploreGroupSummary(labels: readonly string[]) {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts]
    .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
    .join(", ");
}
