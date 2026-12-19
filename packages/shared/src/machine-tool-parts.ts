import { createTwoFilesPatch } from "diff";
import type { DynamicToolUIPart, ToolUIPart, UIMessage } from "ai";
import { Equal, Predicate } from "effect";

import { deferredToolContent, isMachineToolOutput, MACHINE_TOOLS, type MachineToolOutput } from "./deferred-tool-content";
import { createdFileContent, patchHunks } from "./patch";
import { toolKind, type ToolDiffPayload } from "./tool-parts";
import { getToolName, isToolUIPart } from "./ui-message-parts";

type Part = UIMessage["parts"][number];
type ToolPart = ToolUIPart | DynamicToolUIPart;
type OutputPart = Extract<ToolPart, { state: "output-available" }>;

const MAX_DIFF_SOURCE_CHARS = 2 * 1024 * 1024;

type FileChange = { path: string; oldContent: string; newContent: string };

export type FileToolInput = {
  path?: string;
  created: boolean;
  contents: readonly string[];
  change?: FileChange;
};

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

const PATCH_OPERATIONS: ReadonlySet<unknown> = new Set(["create_file", "update_file", "delete_file"]);

const hunkLines = (hunks: readonly string[]) => {
  const text = hunks.filter(Boolean).join("\n");
  return text ? `${text}\n` : "";
};

function patchToolInput(input: unknown): FileToolInput {
  const operation = Predicate.isObject(input) && Predicate.isObject(input.operation) ? input.operation : {};
  const { type, path, diff = "" } = operation;
  if (!PATCH_OPERATIONS.has(type) || !Predicate.isString(path) || !Predicate.isString(diff)) return { created: false, contents: [] };
  const created = type === "create_file";
  try {
    if (created) return { path, created, contents: [createdFileContent(diff)] };
    if (type === "delete_file") return { path, created, contents: [] };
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
  if (slug === "write") return { path, created: true, contents: Predicate.isString(fields.content) ? [fields.content] : [] };

  const edits: readonly unknown[] = Array.isArray(fields.edits) ? fields.edits : [];
  const whole = edits.filter((edit): edit is { oldText: string; newText: string } =>
    Predicate.isObject(edit) && Predicate.isString(edit.oldText) && Predicate.isString(edit.newText));
  return {
    path,
    created: false,
    contents: whole.map((edit) => edit.newText),
    ...(path !== undefined && whole.length > 0 && whole.length === edits.length
      ? { change: { path, oldContent: editSide(whole.map((edit) => edit.oldText)), newContent: editSide(whole.map((edit) => edit.newText)) } }
      : {}),
  };
}

const editSide = (texts: readonly string[]) => {
  const [only] = texts;
  return texts.length === 1 && only !== undefined ? only : texts.filter(Boolean).map((text) => text.endsWith("\n") ? text : `${text}\n`).join("");
};

function toolResult(slug: string, output: unknown): MachineToolOutput | null {
  if (slug !== "apply_patch") return isMachineToolOutput(output) ? output : null;
  if (!Predicate.isObject(output)) return null;
  const { status, output: text = "" } = output;
  if ((status !== "completed" && status !== "failed") || !Predicate.isString(text)) return null;
  return status === "completed" ? { ok: true, text } : { ok: false, text: text || "The patch could not be applied." };
}

function shownDetails(slug: string, input: unknown) {
  const file = fileToolInput(slug, input);
  const path = file ? file.path : Predicate.isObject(input) && Predicate.isString(input.path) ? input.path : undefined;
  return {
    ...(path === undefined ? {} : { path }),
    ...(file?.change ? { diff: toolDiffPayload(file.change) } : {}),
  };
}

function readResult(part: OutputPart, slug: string): ToolPart {
  const { output, state: _state, preliminary, ...call } = part;
  if (preliminary) return { ...call, state: "input-available" } as ToolPart;
  const result = toolResult(slug, output);
  if (!result) return part;
  const deferredContent = deferredToolContent(output);
  return (result.ok
    ? {
      ...call,
      state: "output-available",
      output: { content: result.text, details: shownDetails(slug, part.input), ...(deferredContent ? { deferredContent } : {}) },
    }
    : { ...call, state: "output-error", errorText: result.text || "Tool failed." }) as ToolPart;
}

const readParts = new WeakMap<Part, { source: OutputPart; read: ToolPart }>();

export function readMachineToolPart(part: Part, previous?: Part): Part {
  if (!isToolUIPart(part) || part.state !== "output-available") return part;
  const known = readParts.get(part);
  if (known && known.source.input === part.input && known.source.output === part.output
    && known.source.preliminary === part.preliminary) return known.read;
  const slug = getToolName(part);
  if (!MACHINE_TOOLS.has(slug) && slug !== "apply_patch") return part;
  const source = { ...part };
  const prior = previous && readParts.get(previous);
  const read = prior && !part.preliminary && (slug === "apply_patch" || slug === "edit") && Equal.equals(prior.source, source)
    ? prior.read
    : readResult(source, slug);
  readParts.set(part, { source, read });
  return read;
}
