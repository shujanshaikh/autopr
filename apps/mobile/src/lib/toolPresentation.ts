import { fileToolInput } from "@autopr/shared/machine-tool-parts";
import {
  commandLabel,
  displayToolLabel,
  fileOperationLabel,
  formatToolSummaryLine,
  pathBasename,
  shortDirectory,
  toolKind,
  toolSlugFromPart,
} from "@autopr/shared/tool-parts";

type ToolHeader = {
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
  const file = fileToolInput(slug, input);

  if (file) {
    return {
      slug,
      label: fileOperationLabel(file.created, streaming, failed),
      summary: file.path ? pathBasename(file.path) : "",
      path: file.path,
      explore: false,
    };
  }

  if (toolKind(slug) === "command") {
    return { slug, label: commandLabel(input), summary: formatToolSummaryLine(slug, input), explore: false };
  }

  const path = typeof input === "object" && input !== null && "path" in input && typeof input.path === "string"
    ? input.path
    : undefined;

  return {
    slug,
    label: displayToolLabel(slug),
    summary: formatToolSummaryLine(slug, input),
    path,
    explore: true,
  };
}

export function exploreGroupSummary(labels: readonly string[]) {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts]
    .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
    .join(", ");
}
