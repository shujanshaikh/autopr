import type { UIMessage } from "ai";
import { Predicate } from "effect";

import type { AgentToolName } from "./agent-contract";
import { getToolName, isToolUIPart } from "./ui-message-parts";

type Part = UIMessage["parts"][number];

export const MACHINE_TEXT_TOOLS: ReadonlySet<string> = new Set<AgentToolName>([
  "run",
  "read_file",
  "write_file",
  "edit_file",
  "start_process",
  "process_logs",
  "stop_process",
]);

const METADATA_LINE =
  /^(?:sha=\S+ lines=\d+ nextOffset=\S+|name=\S+ cursor=\d+ use=process_logs|cursor=\d+ more=(?:true|false))$/;

export const MIN_DEFERRED_TOOL_CHARS = 2_000;

export type DeferredToolContent = {
  threadId: string;
  messageId: string;
  piece: string;
  toolCallId: string;
  chars: number;
};

export function splitMachineToolText(output: unknown): { ok: boolean; header: string; body: string } | null {
  const text = Predicate.isString(output) ? output : Predicate.isObject(output) ? output.text : undefined;
  if (typeof text !== "string") return null;

  const lines = text.split("\n");
  const status = /^(OK|FAILED)\b/.exec(lines[0] ?? "")?.[1];
  if (!status || lines[1] !== "output:") return null;

  let bodyStart = 2;
  while (bodyStart < lines.length && METADATA_LINE.test(lines[bodyStart] ?? "")) bodyStart += 1;

  return {
    ok: status === "OK",
    header: lines.slice(0, bodyStart).join("\n"),
    body: lines.slice(bodyStart).join("\n").replace(/\n+$/, ""),
  };
}

export function deferredToolContent(output: unknown): DeferredToolContent | undefined {
  if (!Predicate.isObject(output) || !Predicate.isObject(output.deferredContent)) return undefined;
  const { threadId, messageId, piece, toolCallId, chars } = output.deferredContent;
  return Predicate.isString(threadId) && Predicate.isString(messageId) && Predicate.isString(piece)
    && Predicate.isString(toolCallId) && Predicate.isNumber(chars)
    ? { threadId, messageId, piece, toolCallId, chars }
    : undefined;
}

export function deferMachineToolContent(
  part: Part,
  source: Pick<DeferredToolContent, "threadId" | "messageId" | "piece">,
): Part {
  if (!isToolUIPart(part) || part.state !== "output-available" || part.preliminary) return part;
  if (!MACHINE_TEXT_TOOLS.has(getToolName(part))) return part;
  const split = splitMachineToolText(part.output);
  if (!split?.ok || split.body.length < MIN_DEFERRED_TOOL_CHARS) return part;
  const deferredContent: DeferredToolContent = { ...source, toolCallId: part.toolCallId, chars: split.body.length };
  return { ...part, output: { text: `${split.header}\n`, deferredContent } };
}

export function machineToolContent(parts: readonly Part[], toolCallId: string): string | undefined {
  for (const part of parts) {
    if (!isToolUIPart(part) || part.toolCallId !== toolCallId || part.state !== "output-available") continue;
    return splitMachineToolText(part.output)?.body;
  }
  return undefined;
}
