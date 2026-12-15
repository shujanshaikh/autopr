import type { UIMessage } from "ai";
import { Predicate } from "effect";

import type { AgentToolName } from "./agent-contract";
import { getToolName, isToolUIPart } from "./ui-message-parts";

type Part = UIMessage["parts"][number];

export interface MachineToolOutput {
  readonly ok: boolean;
  readonly text: string;
}

export const MACHINE_TOOLS: ReadonlySet<string> = new Set<AgentToolName>([
  "read",
  "bash",
  "edit",
  "write",
  "start_process",
  "process_logs",
  "stop_process",
]);

const MIN_DEFERRED_TOOL_CHARS = 2_000;

export type DeferredToolContent = {
  threadId: string;
  messageId: string;
  piece: string;
  toolCallId: string;
};

export function isMachineToolOutput(output: unknown): output is MachineToolOutput {
  return Predicate.isObject(output) && Predicate.isBoolean(output.ok) && Predicate.isString(output.text);
}

export function deferredToolContent(output: unknown): DeferredToolContent | undefined {
  return Predicate.isObject(output) && Predicate.isObject(output.deferredContent)
    ? output.deferredContent as DeferredToolContent
    : undefined;
}

export function deferMachineToolContent(
  part: Part,
  source: Pick<DeferredToolContent, "threadId" | "messageId" | "piece">,
): Part {
  if (!isToolUIPart(part) || part.state !== "output-available") return part;
  const { output } = part;
  if (!MACHINE_TOOLS.has(getToolName(part)) || !isMachineToolOutput(output)) return part;
  if (!output.ok || output.text.length < MIN_DEFERRED_TOOL_CHARS) return part;
  return { ...part, output: { ok: true, text: "", deferredContent: { ...source, toolCallId: part.toolCallId } } };
}

export function machineToolContent(parts: readonly Part[], toolCallId: string): string | undefined {
  for (const part of parts) {
    if (!isToolUIPart(part) || part.toolCallId !== toolCallId || part.state !== "output-available") continue;
    return isMachineToolOutput(part.output) ? part.output.text : undefined;
  }
  return undefined;
}
