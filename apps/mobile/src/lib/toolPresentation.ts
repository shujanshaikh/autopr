import {
  bashHeaderLabel,
  displayToolLabel,
  fileOperationLabel,
  formatToolSummaryLine,
  isExploreTool,
  pathBasename,
  shortDirectory,
  toolSlugFromPart,
} from "@autopr/shared/tool-parts";

export type ToolHeader = {
  slug: string;
  label: string;
  summary: string;
  path?: string;
  explore: boolean;
};

export function fileDirectoryLabel(filePath: string) {
  return shortDirectory(filePath.replace(/\\/g, "/").split("/").filter(Boolean).slice(0, -1).join("/"));
}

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

export function exploreGroupSummary(labels: readonly string[]) {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts]
    .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
    .join(", ");
}
