import type { UIMessageChunk } from "ai";

export const COMPACTION_PART = "data-compaction";
export const PROVIDER_COMPACTION = "openai.compaction";

type Metadata = Record<string, Record<string, unknown> | undefined> | undefined;

const isSummary = (metadata: Metadata) => metadata?.anthropic?.type === "compaction";

export function replyText(content: ReadonlyArray<{ type: string; text?: string; providerMetadata?: unknown }>) {
  return content
    .flatMap((part) => part.type === "text" && typeof part.text === "string" && !isSummary(part.providerMetadata as Metadata) ? [part.text] : [])
    .join("")
    .trim();
}

export function compactionNotices() {
  const summaries = new Map<string, string>();
  return (chunk: UIMessageChunk): UIMessageChunk[] => {
    if (chunk.type === "custom") return chunk.kind === PROVIDER_COMPACTION ? [chunk] : [];
    if (chunk.type === "text-start" && isSummary(chunk.providerMetadata as Metadata)) {
      summaries.set(chunk.id, "");
      return [];
    }
    if (chunk.type === "text-delta" || chunk.type === "text-end") {
      const summary = summaries.get(chunk.id);
      if (summary === undefined) return [chunk];
      if (chunk.type === "text-delta") {
        summaries.set(chunk.id, summary + chunk.delta);
        return [];
      }
      summaries.delete(chunk.id);
      return summary.trim() ? [{ type: COMPACTION_PART, data: { summary } }] : [];
    }
    return [chunk];
  };
}
