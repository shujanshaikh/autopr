import type { UIMessage } from "ai";

type Part = UIMessage["parts"][number];

export const SUB_AGENT_TRANSCRIPT_MAX_BYTES = 512 * 1024;
const MAX_TOOL_TEXT = 4_000;
const MAX_REPLY_TEXT = 20_000;
const MAX_DEPTH = 8;
const DROPPED_FIELDS = new Set(["providerMetadata", "callProviderMetadata"]);

export type SubAgentStatus = "running" | "completed" | "failed";

export function subAgentStreamKey(toolCallId: string) {
  return `sub-agent.${toolCallId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function shorten(value: unknown, limit: number, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > limit ? `${value.slice(0, limit)}\n[${value.length - limit} more characters not kept]` : value;
  }
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => shorten(item, limit, depth + 1));
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) =>
    DROPPED_FIELDS.has(key) ? [] : [[key, shorten(item, limit, depth + 1)]]));
}

const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

export function compactSubAgentParts(parts: readonly Part[], maxBytes = SUB_AGENT_TRANSCRIPT_MAX_BYTES) {
  const compact = parts.map((part) =>
    shorten(part, part.type === "text" || part.type === "reasoning" ? MAX_REPLY_TEXT : MAX_TOOL_TEXT) as Part);
  const sizes = compact.map(byteLength);
  let total = sizes.reduce((sum, size) => sum + size, 0);
  let start = 0;
  while (total > maxBytes && start < compact.length - 1) {
    total -= sizes[start] ?? 0;
    start += 1;
  }
  return { parts: compact.slice(start), omitted: start };
}
