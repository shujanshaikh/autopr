import { createTwoFilesPatch } from "diff";
import { getToolName, isToolUIPart, type DynamicToolUIPart, type ToolUIPart, type UIMessage } from "ai";
import { Predicate } from "effect";

import type { AgentToolName } from "./agent-contract";
import { createdFileContent, patchHunks } from "./patch";
import { toolKind, type ToolDiffPayload } from "./tool-parts";

type Part = UIMessage["parts"][number];
type ToolPart = ToolUIPart | DynamicToolUIPart;

const TEXT_TOOLS: ReadonlySet<string> = new Set<AgentToolName>([
  "run",
  "read_file",
  "write_file",
  "edit_file",
  "start_process",
  "process_logs",
  "stop_process",
]);

const MAX_DIFF_SOURCE_CHARS = 2 * 1024 * 1024;

const METADATA_LINE =
  /^(?:sha=\S+ lines=\d+ nextOffset=\S+|name=\S+ cursor=\d+ use=process_logs|cursor=\d+ more=(?:true|false))$/;

type ToolResult = { ok: boolean; body: string };

type FileChange = { path: string; oldContent: string; newContent: string };

export type FileToolInput = {
  path?: string;
  created: boolean;
  contents: readonly string[];
  change?: FileChange;
};

export function parseMachineToolText(output: unknown): ToolResult | null {
  const text = Predicate.isString(output) ? output : Predicate.isObject(output) ? output.text : undefined;
  if (typeof text !== "string") return null;

  const lines = text.split("\n");
  const status = /^(OK|FAILED)\b/.exec(lines[0] ?? "")?.[1];
  if (!status || lines[1] !== "output:") return null;

  let bodyStart = 2;
  while (bodyStart < lines.length && METADATA_LINE.test(lines[bodyStart] ?? "")) bodyStart += 1;

  return { ok: status === "OK", body: lines.slice(bodyStart).join("\n").replace(/\n+$/, "") };
}

function toolDiffPayload(change: FileChange): ToolDiffPayload {
  const base = {
    renderer: "pierre" as const,
    fileName: change.path,
    status: "modified" as const,
    oldContent: change.oldContent,
    newContent: change.newContent,
  };

  if (change.oldContent.length + change.newContent.length > MAX_DIFF_SOURCE_CHARS) {
    return { ...base, patch: "", patchOmitted: true };
  }

  return {
    ...base,
    patch: createTwoFilesPatch(change.path, change.path, change.oldContent, change.newContent, "before", "after"),
  };
}

type PatchOperation = { type: "create_file" | "update_file" | "delete_file"; path: string; diff?: string };

const PATCH_OPERATIONS: ReadonlySet<unknown> = new Set(["create_file", "update_file", "delete_file"]);

const isPatchOperationType = (value: unknown): value is PatchOperation["type"] => PATCH_OPERATIONS.has(value);

const isOptionalString = (value: unknown): value is string | undefined => value === undefined || Predicate.isString(value);

function patchOperation(input: unknown): PatchOperation | undefined {
  const operation = Predicate.isObject(input) ? input.operation : undefined;
  if (!Predicate.isObject(operation)) return undefined;
  const { type, path, diff } = operation;
  if (!isPatchOperationType(type) || !Predicate.isString(path) || !isOptionalString(diff)) return undefined;
  return { type, path, diff };
}

function patchResult(output: unknown): ToolResult | null {
  if (!Predicate.isObject(output)) return null;
  const { status, output: body } = output;
  if ((status !== "completed" && status !== "failed") || !isOptionalString(body)) return null;
  return status === "completed"
    ? { ok: true, body: body ?? "" }
    : { ok: false, body: body || "The patch could not be applied." };
}

const hunkLines = (hunks: readonly string[]) => {
  const text = hunks.filter(Boolean).join("\n");
  return text ? `${text}\n` : "";
};

function patchToolInput(input: unknown): FileToolInput {
  const operation = patchOperation(input);
  if (!operation) return { created: false, contents: [] };
  const { path, diff = "" } = operation;
  const created = operation.type === "create_file";
  try {
    if (created) return { path, created, contents: [createdFileContent(diff)] };
    if (operation.type === "delete_file") return { path, created, contents: [] };
    const hunks = patchHunks(diff);
    return {
      path,
      created,
      contents: hunks.map((hunk) => hunk.newText),
      change: { path, oldContent: hunkLines(hunks.map((hunk) => hunk.oldText)), newContent: hunkLines(hunks.map((hunk) => hunk.newText)) },
    };
  } catch {
    return { path, created, contents: [] };
  }
}

export function fileToolInput(slug: string, input: unknown): FileToolInput | undefined {
  if (toolKind(slug) !== "file") return undefined;
  if (slug === "apply_patch") return patchToolInput(input);

  const fields = Predicate.isObject(input) ? input : {};
  const path = Predicate.isString(fields.path) ? fields.path : undefined;
  const created = slug === "write_file";
  const content = created ? fields.content : fields.replace;
  if (!Predicate.isString(content)) return { path, created, contents: [] };
  return {
    path,
    created,
    contents: [content],
    ...(!created && path !== undefined && Predicate.isString(fields.find)
      ? { change: { path, oldContent: fields.find, newContent: content } }
      : {}),
  };
}

function toolResult(slug: string, output: unknown): ToolResult | null {
  if (slug !== "apply_patch") return parseMachineToolText(output);
  return patchResult(output);
}

function shownDetails(slug: string, input: unknown) {
  const file = fileToolInput(slug, input);
  const path = file ? file.path : Predicate.isObject(input) && Predicate.isString(input.path) ? input.path : undefined;
  return {
    ...(path === undefined ? {} : { path }),
    ...(file?.change ? { diff: toolDiffPayload(file.change) } : {}),
  };
}

function readResult(part: Extract<ToolPart, { state: "output-available" }>, slug: string): ToolPart {
  const { output, state: _state, preliminary, ...call } = part;
  if (preliminary) return { ...call, state: "input-available" } as ToolPart;
  const result = toolResult(slug, output);
  if (!result) return part;
  return (result.ok
    ? { ...call, state: "output-available", output: { content: result.body, details: shownDetails(slug, part.input) } }
    : { ...call, state: "output-error", errorText: result.body || "Tool failed." }) as ToolPart;
}

const readParts = new WeakMap<object, Part>();

export function readMachineToolPart(part: Part): Part {
  if (!isToolUIPart(part) || part.state !== "output-available") return part;
  const slug = getToolName(part);
  if (!TEXT_TOOLS.has(slug) && slug !== "apply_patch") return part;
  const known = readParts.get(part);
  if (known) return known;
  const read = readResult(part, slug);
  readParts.set(part, read);
  return read;
}
