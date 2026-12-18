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
const INITIAL_DEFERRED_POLL_MS = 1_500;
const LIVE_DEFERRED_MAX_RETRIES = 12;
const SETTLED_DEFERRED_MAX_RETRIES = 4;

export type DeferredToolContent = {
  threadId: string;
  messageId: string;
  piece?: string;
  toolCallId: string;
};

export type DeferredToolSource = Pick<DeferredToolContent, "threadId" | "messageId" | "piece">;

export class DeferredToolContentPendingError extends Error {
  constructor(message = "Output is still saving.") {
    super(message);
    this.name = "DeferredToolContentPendingError";
  }
}

export function isMachineToolOutput(output: unknown): output is MachineToolOutput {
  return Predicate.isObject(output) && Predicate.isBoolean(output.ok) && Predicate.isString(output.text);
}

export function deferredToolContent(output: unknown): DeferredToolContent | undefined {
  if (!Predicate.isObject(output) || !Predicate.isObject(output.deferredContent)) return undefined;
  const { threadId, messageId, piece, toolCallId } = output.deferredContent;
  if (!Predicate.isString(threadId) || !Predicate.isString(messageId) || !Predicate.isString(toolCallId)) {
    return undefined;
  }
  if (piece !== undefined && !Predicate.isString(piece)) return undefined;
  return piece === undefined
    ? { threadId, messageId, toolCallId }
    : { threadId, messageId, piece, toolCallId };
}

export function loadToolContentArgs(deferred: DeferredToolContent) {
  return {
    threadId: deferred.threadId,
    messageId: deferred.messageId,
    ...(deferred.piece === undefined ? {} : { piece: deferred.piece }),
    toolCallId: deferred.toolCallId,
  };
}

export function deferredToolRetry(failureCount: number, error: unknown, live: boolean): boolean {
  if (error instanceof DeferredToolContentPendingError) {
    return failureCount < (live ? LIVE_DEFERRED_MAX_RETRIES : SETTLED_DEFERRED_MAX_RETRIES);
  }
  return failureCount < 1;
}

export function deferredToolRetryDelay(attempt: number, error: unknown): number {
  return error instanceof DeferredToolContentPendingError
    ? Math.min(INITIAL_DEFERRED_POLL_MS * 2 ** Math.floor(attempt / 3), 12_000)
    : Math.min(1_000 * 2 ** attempt, 30_000);
}

export function deferMachineToolOutput(
  toolName: string,
  toolCallId: string,
  output: unknown,
  source: DeferredToolSource,
): unknown {
  if (!MACHINE_TOOLS.has(toolName) || !isMachineToolOutput(output)) return output;
  if (!output.ok || output.text.length < MIN_DEFERRED_TOOL_CHARS) return output;
  return {
    ok: true,
    text: source.piece === undefined ? "Full output will be available in the saved reply." : "",
    deferredContent: {
      threadId: source.threadId,
      messageId: source.messageId,
      ...(source.piece === undefined ? {} : { piece: source.piece }),
      toolCallId,
    },
  };
}

export function deferMachineToolContent(
  part: Part,
  source: DeferredToolSource,
): Part {
  if (!isToolUIPart(part) || part.state !== "output-available") return part;
  const output = deferMachineToolOutput(getToolName(part), part.toolCallId, part.output, source);
  return output === part.output ? part : { ...part, output };
}

export function machineToolContent(parts: readonly Part[], toolCallId: string): string | undefined {
  for (const part of parts) {
    if (!isToolUIPart(part) || part.toolCallId !== toolCallId || part.state !== "output-available") continue;
    return isMachineToolOutput(part.output) ? part.output.text : undefined;
  }
  return undefined;
}
