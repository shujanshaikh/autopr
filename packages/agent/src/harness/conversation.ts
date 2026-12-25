import { COMPACTION_PART, hasFinalToolState } from "@autopr/shared/assistant-parts";
import { isMachineToolOutput } from "@autopr/shared/deferred-tool-content";
import { PATCH_TOOL } from "@autopr/shared/patch";
import { getToolName, isToolUIPart, type JSONValue, type ModelMessage, type UIMessage, type UIMessageChunk } from "ai";
import { Option, Predicate, Schema } from "effect";

import type { ProviderOptions } from "./model";

export type Part = UIMessage["parts"][number];
type ToolPart = Extract<Part, { toolCallId: string }>;
type AssistantContent = Exclude<Extract<ModelMessage, { role: "assistant" }>["content"], string>;
type ToolContent = Extract<ModelMessage, { role: "tool" }>["content"];
type ToolOutput = Extract<ToolContent[number], { type: "tool-result" }>["output"];
type UserContent = Exclude<Extract<ModelMessage, { role: "user" }>["content"], string>;

export type Entry =
  | { readonly kind: "user"; readonly text: string; readonly messages: readonly ModelMessage[] }
  | { readonly kind: "step"; readonly messages: readonly ModelMessage[] }
  | { readonly kind: "note"; readonly messages: readonly ModelMessage[] };

export const Compaction = Schema.Struct({
  summary: Schema.String,
  request: Schema.optionalKey(Schema.String),
  readFiles: Schema.Array(Schema.String),
  modifiedFiles: Schema.Array(Schema.String),
  kept: Schema.Natural,
  tokensBefore: Schema.Finite,
});
export type Compaction = typeof Compaction.Type;

const decodeCompaction = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literal(COMPACTION_PART), data: Compaction }));

const compactionOf = (part: Part) => Option.getOrUndefined(Option.map(decodeCompaction(part), ({ data }) => data));

export interface TurnRequest {
  readonly text: string;
  readonly context?: string | undefined;
  readonly files?: UserContent | undefined;
}

export interface Conversation {
  readonly preamble?: string | undefined;
  readonly context?: string | undefined;
  readonly compaction?: Compaction | undefined;
  readonly entries: readonly Entry[];
}

export const INTERRUPTED_TOOL_CALL =
  "The worker running this turn restarted before this call finished, so its result is unknown. Check the workspace before you rely on it or repeat it.";

export const RESUME_NOTE =
  "[Autopr] This turn moved to a new worker. Continue the task from where you left off, and do not repeat work that is already done.";

const CACHED_QUESTIONS = 2;

export const note = (text: string): Entry => ({ kind: "note", messages: [{ role: "user", content: text }] });

export function toolResultOutput(toolName: string, output: unknown): ToolOutput {
  if (toolName === PATCH_TOOL) return { type: "json", value: output as JSONValue };
  if (isMachineToolOutput(output)) {
    const value = output.text || "(no output)";
    return output.ok ? { type: "text", value } : { type: "error-text", value };
  }
  if (Predicate.isString(output)) return { type: "text", value: output };
  return { type: "json", value: (output ?? null) as JSONValue };
}

function replyOptions(metadata: ProviderOptions | undefined) {
  const phase = metadata?.openai?.phase;
  return phase === undefined ? {} : { providerOptions: { openai: { phase } } };
}

function callInput(part: ToolPart): Record<string, unknown> {
  const input: unknown = part.input ?? ("rawInput" in part ? part.rawInput : undefined);
  return Predicate.isObject(input) ? input as Record<string, unknown> : {};
}

function toolResult(part: ToolPart, toolName: string): ToolOutput | undefined {
  if (part.state === "output-available") return toolResultOutput(toolName, part.output);
  if (part.state !== "output-error") return undefined;
  return toolName === PATCH_TOOL
    ? { type: "json", value: { status: "failed", output: part.errorText } }
    : { type: "error-text", value: part.errorText };
}

export function stepMessages(parts: readonly Part[]): ModelMessage[] {
  const said: AssistantContent = [];
  const results: ToolContent = [];
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text.trim()) said.push({ type: "text", text: part.text, ...replyOptions(part.providerMetadata as ProviderOptions | undefined) });
      continue;
    }
    if (!isToolUIPart(part) || !hasFinalToolState(part)) continue;
    const toolName = getToolName(part);
    const { toolCallId } = part;
    const input = callInput(part);
    const output = toolResult(part, toolName);
    if (!output || (toolName === PATCH_TOOL && !Predicate.isObject(input.operation))) continue;
    said.push({ type: "tool-call", toolCallId, toolName, input });
    results.push({ type: "tool-result", toolCallId, toolName, output });
  }
  if (said.length === 0) return [];
  return [{ role: "assistant", content: said }, ...(results.length > 0 ? [{ role: "tool" as const, content: results }] : [])];
}

function userEntry(parts: Part[]): Entry[] {
  const lines = parts.flatMap((part) => {
    if (part.type === "text") return part.text.trim() ? [part.text.trim()] : [];
    return part.type === "file" ? [`[Attached file: ${part.filename ?? part.mediaType}]`] : [];
  });
  const text = lines.join("\n\n");
  return text ? [{ kind: "user", text, messages: [{ role: "user", content: text }] }] : [];
}

export function replaySuffix(needed: number, role: UIMessage["role"], parts: Part[]) {
  if (role === "user" && Number.isFinite(needed)) return { needed: needed - userEntry(parts).length, parts };
  if (role !== "assistant") return { needed, parts };

  let end = parts.length;
  for (let i = end - 1; i >= -1; i--) {
    const part = parts[i];
    const summary = part?.type === COMPACTION_PART ? compactionOf(part) : undefined;
    if (part && part.type !== "step-start" && !summary) continue;
    if (Number.isFinite(needed) && stepMessages(parts.slice(i + 1, end)).length > 0) needed--;
    if (summary) needed = Math.min(needed, summary.kept);
    if (needed === 0) return { needed, parts: parts.slice(Math.max(i, 0)) };
    end = i;
  }
  return { needed, parts };
}

function requestEntry(request: TurnRequest): Entry {
  const text = request.context ? `${request.context}\n\n${request.text}` : request.text;
  return { kind: "user", text: request.text, messages: [{ role: "user", content: [{ type: "text", text }, ...(request.files ?? [])] }] };
}

export function lastEntries(entries: readonly Entry[], count: number): Entry[] {
  let start = entries.length;
  for (let left = count; left > 0 && start > 0; start -= 1) {
    if (entries[start - 1]!.kind !== "note") left -= 1;
  }
  return entries.slice(start);
}

export function buildConversation(options: {
  readonly preamble?: string | undefined;
  readonly history: readonly UIMessage[];
  readonly request: TurnRequest;
  readonly partial: readonly Part[];
  readonly questionOptions?: ProviderOptions | undefined;
  readonly historyOptions?: ProviderOptions | undefined;
}): Conversation {
  let entries: Entry[] = [];
  let compaction: Compaction | undefined;
  const replay = (parts: readonly Part[]) => {
    let step: Part[] = [];
    const close = () => {
      const messages = stepMessages(step);
      if (messages.length > 0) entries.push({ kind: "step", messages });
      step = [];
    };
    for (const part of parts) {
      const compacted = compactionOf(part);
      if (part.type === "step-start" || compacted) close();
      if (compacted) {
        compaction = compacted;
        entries = lastEntries(entries, compacted.kept);
      } else {
        step.push(part);
      }
    }
    close();
  };
  for (const message of options.history) {
    if (message.role === "user") entries.push(...userEntry(message.parts));
    else if (message.role === "assistant") replay(message.parts);
  }
  if (options.historyOptions) entries = cachedUpToHere(entries, options.historyOptions);
  if (options.questionOptions) entries = cachedUpToQuestions(entries, options.questionOptions);
  const request = requestEntry(options.request);
  entries.push(request);
  replay(options.partial);
  if (options.partial.length > 0) entries.push(note(RESUME_NOTE));
  return {
    preamble: options.preamble,
    context: entries.includes(request) ? undefined : options.request.context,
    compaction,
    entries,
  };
}

function cachedUpToHere(entries: readonly Entry[], providerOptions: ProviderOptions): Entry[] {
  const lastTurn = entries.map((entry) => entry.kind).lastIndexOf("user");
  return entries.map((entry, index) => index === entries.length - 1 || index === lastTurn - 1
    ? { ...entry, messages: entry.messages.map((message, at) => at === entry.messages.length - 1 ? { ...message, providerOptions } : message) }
    : entry);
}

function cachedUpToQuestions(entries: readonly Entry[], providerOptions: ProviderOptions): Entry[] {
  const questions = entries.filter((entry) => entry.kind === "user").slice(-CACHED_QUESTIONS);
  return entries.map((entry) => entry.kind === "user" && questions.includes(entry)
    ? { ...entry, messages: [{ role: "user", content: [{ type: "text", text: entry.text, providerOptions }] }] }
    : entry);
}

const fileList = (tag: string, files: readonly string[]) => files.length > 0 ? `<${tag}>\n${files.join("\n")}\n</${tag}>` : undefined;

export function compactionText(compaction: Compaction) {
  return [
    "[Autopr] The conversation before this point was replaced by this summary. Continue the work from it, and do not repeat what is already done. Read a file or run a command again when you need its exact content.",
    `<summary>\n${compaction.summary}\n</summary>`,
    fileList("read-files", compaction.readFiles),
    fileList("modified-files", compaction.modifiedFiles),
    compaction.request ? `The request the work was on at that point, word for word:\n<request>\n${compaction.request}\n</request>` : undefined,
  ].filter(Boolean).join("\n\n");
}

export function conversationMessages({ preamble, context, compaction, entries }: Conversation): ModelMessage[] {
  const summary = compaction ? [compactionText(compaction), context].filter(Boolean).join("\n\n") : undefined;
  return [
    ...[preamble, summary].flatMap((content): ModelMessage[] => content ? [{ role: "user", content }] : []),
    ...entries.flatMap((entry) => entry.messages),
  ];
}

export function resumableParts(parts: readonly Part[]): Part[] {
  const settled = parts.flatMap((part): Part[] => {
    if (isToolUIPart(part)) {
      if (hasFinalToolState(part)) return [part];
      if (part.state === "input-streaming" || part.input === undefined) return [];
      const { type, toolCallId, input } = part;
      const metadata = part.callProviderMetadata ? { callProviderMetadata: part.callProviderMetadata } : {};
      const name = part.type === "dynamic-tool" ? { toolName: part.toolName } : {};
      return [{ type, toolCallId, input, ...metadata, ...name, state: "output-error", errorText: INTERRUPTED_TOOL_CALL } as Part];
    }
    if (part.type === "reasoning") {
      if (!("providerMetadata" in part) && part.state !== "streaming") return [part];
      const cleaned: Record<string, unknown> = { ...part };
      delete cleaned.providerMetadata;
      if (part.state === "streaming") cleaned.state = "done";
      return [cleaned as Part];
    }
    if (part.type === "text" && part.state === "streaming") return [{ ...part, state: "done" }];
    return [part];
  });
  while (settled.at(-1)?.type === "step-start") settled.pop();
  return settled;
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
    } else if (part.type === "text" || part.type === "reasoning") {
      const metadata = part.type === "text" && part.providerMetadata ? { providerMetadata: part.providerMetadata } : {};
      chunks.push(
        { type: `${part.type}-start`, id, ...metadata },
        { type: `${part.type}-delta`, id, delta: part.text },
        { type: `${part.type}-end`, id, ...metadata },
      );
    } else if (part.type === COMPACTION_PART) {
      chunks.push({ type: COMPACTION_PART, data: (part as { data: unknown }).data });
    } else if (isToolUIPart(part) && hasFinalToolState(part)) {
      const dynamic = part.type === "dynamic-tool";
      const call = { toolCallId: part.toolCallId, ...(dynamic ? { dynamic } : {}) };
      const toolName = getToolName(part);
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
