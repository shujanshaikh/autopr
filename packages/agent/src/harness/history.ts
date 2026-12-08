import { hasFinalToolState } from "@autopr/shared/assistant-parts";
import { convertToModelMessages, isToolUIPart, type ModelMessage, type ToolSet, type UIMessage, type UIMessageChunk } from "ai";

import { COMPACTION_PART, PROVIDER_COMPACTION } from "./compaction";
import { pruneToolTraffic } from "./loop";
import { PATCH_TOOL } from "./patch";

type Part = UIMessage["parts"][number];

const MAX_HISTORY_CHARS = 160_000;
const MAX_MESSAGE_CHARS = 24_000;

export const INTERRUPTED_TOOL_CALL =
  "The worker running this turn restarted before this call finished, so its result is unknown. Check the workspace before you rely on it or repeat it.";

const MAX_RESUME_CHARS = 600_000;

const SUMMARY_HEADING = "[Autopr] Summary of the earlier work in this turn:";

export const RESUME_NOTE =
  "[Autopr] This turn moved to a new worker. Continue the task from where you left off, and do not repeat work that is already done.";

function clip(text: string) {
  if (text.length <= MAX_MESSAGE_CHARS) return text;
  const half = MAX_MESSAGE_CHARS / 2;
  return `${text.slice(0, half)}\n[${text.length - MAX_MESSAGE_CHARS} characters left out]\n${text.slice(-half)}`;
}

function messageText(message: UIMessage) {
  const lines = message.parts.flatMap((part) => {
    if (part.type === "text") return part.text.trim() ? [part.text.trim()] : [];
    if (part.type === "file" && message.role === "user") return [`[Attached file: ${part.filename ?? part.mediaType}]`];
    return [];
  });
  return clip(lines.join("\n\n"));
}

export function earlierTurns(messages: readonly UIMessage[]): { messages: ModelMessage[]; omitted: number } {
  const spoken = messages.flatMap((message): Array<{ role: "user" | "assistant"; content: string }> => {
    if (message.role === "system") return [];
    const content = messageText(message);
    return content ? [{ role: message.role, content }] : [];
  });
  let start = spoken.length;
  let length = 0;
  while (start > 0 && length + spoken[start - 1]!.content.length <= MAX_HISTORY_CHARS) {
    start -= 1;
    length += spoken[start]!.content.length;
  }
  while (start < spoken.length && spoken[start]!.role === "assistant") start += 1;
  return { messages: spoken.slice(start), omitted: start };
}

export function resumableParts(parts: readonly Part[]): Part[] {
  const settled = parts.flatMap((part): Part[] => {
    if (isToolUIPart(part)) {
      if (hasFinalToolState(part)) return [part];
      if (part.state === "input-streaming" || part.input === undefined) return [];
      const { type, toolCallId, input } = part;
      const call = { toolCallId, input, ...(part.callProviderMetadata ? { callProviderMetadata: part.callProviderMetadata } : {}) };
      if (type === `tool-${PATCH_TOOL}`) {
        return [{ ...call, type, state: "output-available", output: { status: "failed", output: INTERRUPTED_TOOL_CALL } } as Part];
      }
      const interrupted = { ...call, state: "output-error" as const, errorText: INTERRUPTED_TOOL_CALL };
      return [part.type === "dynamic-tool" ? { ...interrupted, type: "dynamic-tool", toolName: part.toolName } : { ...interrupted, type } as Part];
    }
    if ((part.type === "text" || part.type === "reasoning") && part.state === "streaming") return [{ ...part, state: "done" }];
    return [part];
  });
  while (settled.at(-1)?.type === "step-start") settled.pop();
  return settled;
}

function summaryOf(part: Part) {
  if (part.type !== COMPACTION_PART) return undefined;
  const { data } = part as { data?: { summary?: unknown } };
  return typeof data?.summary === "string" && data.summary.trim() ? data.summary.trim() : undefined;
}

const isProviderCompaction = (part: Part) => part.type === "custom" && part.kind === PROVIDER_COMPACTION;

function sinceLastCompaction(parts: readonly Part[]): Part[] {
  const last = parts.findLastIndex((part) => summaryOf(part) !== undefined || isProviderCompaction(part));
  const summary = last >= 0 ? summaryOf(parts[last]!) : undefined;
  const kept = parts.slice(summary ? last + 1 : Math.max(last, 0)).filter((part) => part.type !== "reasoning" && part.type !== COMPACTION_PART);
  return summary ? [{ type: "text", text: `${SUMMARY_HEADING}\n${summary}`, state: "done" }, ...kept] : kept;
}

export async function resumeMessages(parts: readonly Part[], tools: ToolSet): Promise<ModelMessage[]> {
  const replayed = sinceLastCompaction(parts);
  while (replayed.at(-1)?.type === "step-start") replayed.pop();
  if (replayed.length === 0) return [];
  const converted = await convertToModelMessages([{ role: "assistant", parts: replayed }], { tools, ignoreIncompleteToolCalls: true });
  if (converted.length === 0) return [];
  const sized = JSON.stringify(converted).length > MAX_RESUME_CHARS ? pruneToolTraffic(converted) : converted;
  return [...sized, { role: "user", content: RESUME_NOTE }];
}

export function replayChunks(parts: readonly Part[]): UIMessageChunk[] {
  const chunks: UIMessageChunk[] = [];
  let stepOpen = false;
  parts.forEach((part, index) => {
    const id = `replay-${index}`;
    if (part.type === "step-start") {
      if (stepOpen) chunks.push({ type: "finish-step" });
      chunks.push({ type: "start-step" });
      stepOpen = true;
    } else if (part.type === "text") {
      const metadata = part.providerMetadata ? { providerMetadata: part.providerMetadata } : {};
      chunks.push({ type: "text-start", id, ...metadata }, { type: "text-delta", id, delta: part.text }, { type: "text-end", id, ...metadata });
    } else if (part.type === COMPACTION_PART) {
      chunks.push({ type: COMPACTION_PART, data: (part as { data: unknown }).data });
    } else if (part.type === "custom") {
      chunks.push({ type: "custom", kind: part.kind, ...(part.providerMetadata ? { providerMetadata: part.providerMetadata } : {}) });
    } else if (part.type === "reasoning") {
      const metadata = part.providerMetadata ? { providerMetadata: part.providerMetadata } : {};
      chunks.push({ type: "reasoning-start", id, ...metadata }, { type: "reasoning-delta", id, delta: part.text }, { type: "reasoning-end", id, ...metadata });
    } else if (isToolUIPart(part) && hasFinalToolState(part)) {
      const dynamic = part.type === "dynamic-tool";
      const call = { toolCallId: part.toolCallId, ...(dynamic ? { dynamic } : {}) };
      const toolName = dynamic ? part.toolName : part.type.slice("tool-".length);
      if (part.state === "output-error" && part.input === undefined) {
        chunks.push({ type: "tool-input-error", ...call, toolName, input: "rawInput" in part ? part.rawInput : null, errorText: part.errorText });
        return;
      }
      chunks.push({
        type: "tool-input-available",
        ...call,
        toolName,
        input: part.input,
        ...(part.callProviderMetadata ? { providerMetadata: part.callProviderMetadata } : {}),
      });
      if (part.state === "output-available") chunks.push({ type: "tool-output-available", ...call, output: part.output });
      else if (part.state === "output-error") chunks.push({ type: "tool-output-error", ...call, errorText: part.errorText });
    }
  });
  if (stepOpen) chunks.push({ type: "finish-step" });
  return chunks;
}
