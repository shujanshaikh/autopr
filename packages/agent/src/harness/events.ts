import type { DynamicToolUIPart, TextUIPart, ToolUIPart, UIMessage, UIMessageChunk } from "ai";

import { CREW_TOOL_NAMES } from "@autopr/shared/agent-contract";
import { toolDiffPayload } from "@autopr/shared/sandbox-tool-parts";

export const AUTOPR_MCP_SERVER = "autopr";

type Fields = Record<string, unknown>;

export type HarnessEvent = { id: string; type: string; timestamp: number; data: Fields };

export type HarnessLine =
  | { type: "text_delta"; messageId: string; offset: number; text: string }
  | { type: "event"; event: HarnessEvent; streamedMessageIds: readonly string[] }
  | { type: "done"; status: string }
  | { type: "reconnect" }
  | { type: "error"; message: string };

export type HarnessOutcome = { status: "finished" | "failed" | "interrupted"; error?: string };

export type HarnessPart = { id: string; part: TextUIPart | ToolUIPart | DynamicToolUIPart };

const fields = (value: unknown): Fields | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;

const text = (value: unknown) => typeof value === "string" ? value : undefined;

const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];

export function parseHarnessLine(value: unknown): HarnessLine | undefined {
  const line = fields(value);
  switch (line?.type) {
    case "text_delta": {
      const messageId = text(line.messageId);
      const delta = text(line.text);
      return messageId && delta !== undefined
        ? { type: "text_delta", messageId, offset: typeof line.offset === "number" ? line.offset : 0, text: delta }
        : undefined;
    }
    case "event": {
      const event = fields(line.event);
      const id = text(event?.id);
      const type = text(event?.type);
      if (!event || !id || !type) return undefined;
      return {
        type: "event",
        event: { id, type, timestamp: typeof event.timestamp === "number" ? event.timestamp : 0, data: fields(event.data) ?? {} },
        streamedMessageIds: list(line.streamedMessageIds).filter((messageId) => typeof messageId === "string"),
      };
    }
    case "done":
      return { type: "done", status: text(fields(line.promptRun)?.status) ?? "finished" };
    case "reconnect":
      return { type: "reconnect" };
    case "error":
      return { type: "error", message: text(line.message) ?? text(line.error) ?? "The agent's event stream failed." };
    default:
      return undefined;
  }
}

export function harnessOutcome(status: string, error?: string): HarnessOutcome | undefined {
  if (status === "finished" || status === "interrupted") return { status };
  if (status === "failed") return { status, error: error ?? "The agent's turn failed." };
  return undefined;
}

type StoredEvent = {
  key: string;
  seq: number;
  event: HarnessEvent;
  streamedMessageIds: readonly string[];
  replayedId: string | undefined;
};

export class HarnessTurn {
  private readonly records = new Map<string, StoredEvent>();
  private readonly deltas = new Map<string, string>();
  private error: string | undefined;
  outcome: HarnessOutcome | undefined;

  apply(line: HarnessLine): boolean {
    switch (line.type) {
      case "text_delta": {
        const current = this.deltas.get(line.messageId) ?? "";
        if (line.offset > current.length) return false;
        const next = current.slice(0, line.offset) + line.text;
        if (next === current || current.startsWith(next)) return false;
        this.deltas.set(line.messageId, next);
        return true;
      }
      case "event": {
        const key = `${line.event.timestamp}:${line.event.id}`;
        const existing = this.records.get(key);
        if (line.event.type === "prompt") this.error = text(line.event.data.error) ?? this.error;
        const streamedMessageIds = line.streamedMessageIds.length > 0 ? line.streamedMessageIds : existing?.streamedMessageIds ?? [];
        this.records.set(key, {
          key,
          seq: existing?.seq ?? this.records.size,
          event: line.event,
          streamedMessageIds,
          replayedId: existing ? existing.replayedId : streamedMessageIds.length === 0 ? this.streamingReplyOf(line.event) : undefined,
        });
        return true;
      }
      case "done":
        this.outcome = harnessOutcome(line.status, this.error) ?? { status: "failed", error: `The agent's turn ended as ${line.status}.` };
        return true;
      default:
        return false;
    }
  }

  private claimed() {
    return new Set([...this.records.values()].flatMap((record) =>
      record.replayedId ? [...record.streamedMessageIds, record.replayedId] : record.streamedMessageIds));
  }

  private streamingReplyOf(event: HarnessEvent) {
    const content = event.type === "response" && event.data.is_reverted !== true ? text(event.data.content) : undefined;
    if (!content) return undefined;
    const claimed = this.claimed();
    return [...this.deltas].find(([messageId, value]) => value && !claimed.has(messageId) && content.startsWith(value))?.[0];
  }

  parts(final = false): HarnessPart[] {
    const records = [...this.records.values()].sort((left, right) =>
      left.event.timestamp - right.event.timestamp || left.seq - right.seq);
    const claimed = this.claimed();
    const live = [...this.deltas].flatMap(([messageId, value]): HarnessPart[] => value && !claimed.has(messageId)
      ? [{ id: messageId, part: { type: "text", text: value, state: final ? "done" : "streaming" } }]
      : []);
    const parts = [...records.flatMap(eventParts), ...live];
    return final ? parts.map(stopUnfinishedTool) : parts;
  }
}

function stopUnfinishedTool(entry: HarnessPart): HarnessPart {
  const { part } = entry;
  if (part.type === "text" || part.state !== "input-available") return entry;
  return { ...entry, part: { ...part, state: "output-error", errorText: "Stopped before it finished." } as ToolUIPart | DynamicToolUIPart };
}

function eventParts({ key, event, streamedMessageIds, replayedId }: StoredEvent): HarnessPart[] {
  if (event.type !== "response" || event.data.is_reverted === true) return [];
  const content = text(event.data.content);
  const reply: HarnessPart[] = content
    ? [{ id: streamedMessageIds[0] ?? replayedId ?? key, part: { type: "text", text: content, state: "done" } }]
    : [];
  return [...reply, ...list(event.data.tools).flatMap((tool, index) => toolPart(tool, `${key}:${index}`) ?? [])];
}

function resultPayload(result: Fields | undefined): Fields {
  const content = result?.content;
  if (typeof content === "string") {
    try {
      return fields(JSON.parse(content)) ?? { content };
    } catch {
      return { content };
    }
  }
  if (Array.isArray(content)) return { content: outputText(content) ?? "" };
  return fields(content) ?? {};
}

function outputText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const texts = value.flatMap((item) => text(fields(item)?.text) ?? []);
  return texts.length > 0 ? texts.join("\n") : undefined;
}

const MCP_NAME = /^mcp__(.+?)__(.+)$|^mcp:([^/]+)\/(.+)$/;
const HIDDEN_TOOLS = new Set(["ToolSearch"]);
const CREW_TOOLS = new Set<string>(CREW_TOOL_NAMES);

type Slug = "bash" | "write" | "edit" | "read" | "grep" | "find" | "ls";

const SLUGS_BY_NAME: Record<string, Slug> = {
  Bash: "bash",
  bash: "bash",
  shell: "bash",
  exec_command: "bash",
  local_shell: "bash",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  Read: "read",
  Grep: "grep",
  Glob: "find",
  LS: "ls",
};

const SLUGS_BY_RESULT: Record<string, Slug> = {
  bash_output: "bash",
  file_write: "write",
  file_edit: "edit",
  file_content: "read",
};

function toolPart(value: unknown, fallbackId: string): HarnessPart | undefined {
  const tool = fields(value);
  const use = fields(tool?.use) ?? {};
  const result = fields(tool?.result);
  const payload = resultPayload(result);
  const name = text(use.name) ?? text(payload.toolName) ?? "tool";
  if (HIDDEN_TOOLS.has(name)) return undefined;
  const toolCallId = text(use.id) ?? text(result?.tool_use_id) ?? fallbackId;
  const input = fields(use.input) ?? {};
  const settled = result !== undefined && payload.pending !== true;
  const failed = result?.is_error === true || payload.error === true;
  const slug = SLUGS_BY_RESULT[text(payload.type) ?? ""] ?? SLUGS_BY_NAME[name];
  const mcp = MCP_NAME.exec(name);
  const server = mcp?.[1] ?? mcp?.[3];
  const mcpTool = mcp?.[2] ?? mcp?.[4];

  if (slug) return staticPart(toolCallId, slug, slugInput(slug, input, payload), settled, failed, payload);
  if (server === AUTOPR_MCP_SERVER && mcpTool && CREW_TOOLS.has(mcpTool)) {
    return staticPart(toolCallId, mcpTool, input, settled, failed, payload);
  }
  const toolName = server && mcpTool ? `${server}.${mcpTool}` : name;
  const base = { type: "dynamic-tool" as const, toolCallId, toolName, input };
  if (!settled) return { id: toolCallId, part: { ...base, state: "input-available" } };
  return {
    id: toolCallId,
    part: failed
      ? { ...base, state: "output-error", errorText: errorText(payload) }
      : { ...base, state: "output-available", output: outputText(payload.output) ?? payload.output ?? payload.content ?? payload },
  };
}

function errorText(payload: Fields) {
  return outputText(payload.content) ?? outputText(payload.output) ?? "The tool failed.";
}

function filePath(input: Fields, payload: Fields) {
  return text(input.file_path) ?? text(input.path) ?? text(payload.filePath) ?? "";
}

function edits(input: Fields, payload: Fields) {
  const requested = list(input.edits).length > 0 ? list(input.edits) : [input];
  const pairs = requested.flatMap((edit) => {
    const entry = fields(edit) ?? {};
    const oldText = text(entry.old_string) ?? text(entry.oldText);
    const newText = text(entry.new_string) ?? text(entry.newText);
    return oldText !== undefined && newText !== undefined ? [{ oldText, newText }] : [];
  });
  if (pairs.length > 0) return pairs;
  const oldText = text(payload.oldString);
  const newText = text(payload.newString);
  return oldText !== undefined && newText !== undefined ? [{ oldText, newText }] : [];
}

function slugInput(slug: Slug, input: Fields, payload: Fields): Fields {
  switch (slug) {
    case "bash":
      return {
        command: text(input.command) ?? text(payload.command) ?? outputText(input.cmd) ?? "",
        ...(text(input.description) ? { description: input.description } : {}),
      };
    case "write":
      return { path: filePath(input, payload), content: text(input.content) ?? text(payload.content) ?? "" };
    case "edit":
      return { path: filePath(input, payload), edits: edits(input, payload) };
    case "read":
      return { path: filePath(input, payload), ...(typeof input.offset === "number" ? { offset: input.offset } : {}), ...(typeof input.limit === "number" ? { limit: input.limit } : {}) };
    default:
      return Object.fromEntries(Object.entries({ pattern: input.pattern, path: input.path, glob: input.glob }).filter(([, entry]) => entry !== undefined));
  }
}

function slugOutput(slug: string, input: Fields, payload: Fields) {
  const path = text(input.path);
  if (slug === "edit") {
    const changes = list(input.edits).flatMap((edit): Fields[] => {
      const entry = fields(edit);
      return entry ? [entry] : [];
    });
    const diff = path && changes.length > 0
      ? toolDiffPayload({
          path,
          oldContent: changes.map((edit) => text(edit.oldText) ?? "").join("\n"),
          newContent: changes.map((edit) => text(edit.newText) ?? "").join("\n"),
        })
      : undefined;
    return { content: "", details: { ...(path ? { path } : {}), ...(diff ? { diff } : {}) } };
  }
  if (slug === "write") {
    const content = text(input.content);
    const diff = path && content !== undefined ? toolDiffPayload({ path, oldContent: "", newContent: content }) : undefined;
    return { content: "", details: { ...(path ? { path } : {}), ...(diff ? { diff } : {}) } };
  }
  if (slug === "read") return { content: "", details: path ? { path } : {} };
  if (CREW_TOOLS.has(slug)) return outputText(payload.output) ?? text(payload.content) ?? "";
  return { content: outputText(payload.content) ?? outputText(payload.output) ?? "", details: {} };
}

function staticPart(toolCallId: string, slug: string, input: Fields, settled: boolean, failed: boolean, payload: Fields): HarnessPart {
  const type = `tool-${slug}` as const;
  if (!settled) return { id: toolCallId, part: { type, toolCallId, state: "input-available", input } as ToolUIPart };
  return {
    id: toolCallId,
    part: failed
      ? { type, toolCallId, state: "output-error", input, errorText: errorText(payload) } as ToolUIPart
      : { type, toolCallId, state: "output-available", input, output: slugOutput(slug, input, payload) } as ToolUIPart,
  };
}

export type EmittedParts = Map<string, { length: number; ended: boolean; settled: boolean }>;

export function harnessChunks(parts: readonly HarnessPart[], emitted: EmittedParts): UIMessageChunk[] {
  return parts.flatMap(({ id, part }): UIMessageChunk[] => {
    const seen = emitted.get(id);
    const state = seen ?? { length: 0, ended: false, settled: false };
    const chunks: UIMessageChunk[] = [];
    if (part.type === "text") {
      if (!seen) chunks.push({ type: "text-start", id });
      if (part.text.length > state.length) {
        chunks.push({ type: "text-delta", id, delta: part.text.slice(state.length) });
        state.length = part.text.length;
      }
      if (part.state === "done" && !state.ended) {
        chunks.push({ type: "text-end", id });
        state.ended = true;
      }
    } else {
      const dynamic = part.type === "dynamic-tool";
      const toolName = dynamic ? part.toolName : part.type.slice("tool-".length);
      if (!seen) {
        chunks.push({ type: "tool-input-available", toolCallId: part.toolCallId, toolName, input: part.input, ...(dynamic ? { dynamic } : {}) });
      }
      if (!state.settled && part.state === "output-available") {
        chunks.push({ type: "tool-output-available", toolCallId: part.toolCallId, output: part.output, ...(dynamic ? { dynamic } : {}) });
        state.settled = true;
      } else if (!state.settled && part.state === "output-error") {
        chunks.push({ type: "tool-output-error", toolCallId: part.toolCallId, errorText: part.errorText, ...(dynamic ? { dynamic } : {}) });
        state.settled = true;
      }
    }
    emitted.set(id, state);
    return chunks;
  });
}

export function harnessMessageParts(parts: readonly HarnessPart[]): UIMessage["parts"] {
  return parts.map(({ part }) => part);
}
