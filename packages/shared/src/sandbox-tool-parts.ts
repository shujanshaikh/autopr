import { createTwoFilesPatch } from "diff";
import { isToolUIPart, type ToolUIPart, type UIMessage } from "ai";
import { Option, Predicate, Schema } from "effect";

import type { AgentToolName } from "./agent-contract";
import { createdFileContent, patchHunks } from "./patch";
import type { ToolDiffPayload } from "./tool-parts";

type LegacyToolSlug = "bash" | "read" | "write" | "edit" | "process";

const LEGACY_TOOL_SLUGS: Record<string, LegacyToolSlug> = {
  run: "bash",
  read_file: "read",
  write_file: "write",
  edit_file: "edit",
  start_process: "process",
  process_logs: "process",
  stop_process: "process",
} satisfies Partial<Record<AgentToolName, LegacyToolSlug>>;

const PATCH_TOOL: AgentToolName = "apply_patch";

export function isSandboxSdkToolName(name: string): boolean {
  return name in LEGACY_TOOL_SLUGS || name === PATCH_TOOL;
}

const PROCESS_ACTIONS: Record<string, string> = {
  start_process: "start",
  process_logs: "logs",
  stop_process: "stop",
} satisfies Partial<Record<AgentToolName, string>>;

const MAX_DIFF_SOURCE_CHARS = 2 * 1024 * 1024;

const METADATA_LINE =
  /^(?:sha=\S+ lines=\d+ nextOffset=\S+|name=\S+ cursor=\d+ use=process_logs|cursor=\d+ more=(?:true|false))$/;

const OUTPUT_REPLAY_NAME = /^(?:run|read)_[0-9a-f]{32}$/;
const RUN_REPLAY = /^((?:OK|FAILED)[^\n]*\noutput:\nname=)run_[0-9a-f]{32}( cursor=0 use=process_logs\n)/;
const READ_REPLAY = /^(OK[^\n]*\noutput:\nsha=[0-9a-f]+ lines=\d+ nextOffset=\S+\nname=)read_[0-9a-f]{32}( cursor=0 use=process_logs\n)/;

export function isOutputReplayName(name: string): boolean {
  return OUTPUT_REPLAY_NAME.test(name);
}

export function isNotFoundToolText(text: string): boolean {
  return /^FAILED[\s\S]*\ncode=(?:not_found|file_not_found)\b/.test(text);
}

export function comparableSandboxToolText(toolName: string, text: string): string {
  let comparable = text.replace(/^((?:OK|FAILED)\b[^\n]*?) \d+(?:\.\d+)?s\b/, "$1");
  if (toolName === "run" && comparable.includes(" bytes cut, use process_logs]")) {
    comparable = comparable.replace(RUN_REPLAY, "$1replay$2");
  }
  if (toolName === "read_file") comparable = comparable.replace(READ_REPLAY, "$1replay$2");
  return comparable;
}

export type SandboxToolResult = {
  ok: boolean;
  exitCode?: number;
  cwd?: string;
  body: string;
};

const EditFileInput = Schema.Struct({ path: Schema.String, find: Schema.String, replace: Schema.String });
const decodeEditFileInput = Schema.decodeUnknownOption(EditFileInput);

export type SandboxToolFileChange = {
  path: string;
  oldContent: string;
  newContent: string;
};

export function parseSandboxToolText(output: unknown): SandboxToolResult | null {
  const text = Predicate.isString(output) ? output : Predicate.isObject(output) ? output.text : undefined;
  if (typeof text !== "string") {
    return null;
  }

  const lines = text.split("\n");
  const header = lines[0] ?? "";
  const status = /^(OK|FAILED)\b/.exec(header)?.[1];
  if (!status || lines[1] !== "output:") {
    return null;
  }

  let bodyStart = 2;
  while (bodyStart < lines.length && METADATA_LINE.test(lines[bodyStart] ?? "")) {
    bodyStart += 1;
  }

  const exit = /(?:^| )exit=(-?\d+)\b/.exec(header)?.[1];
  const cwd = / cwd=(.+)$/.exec(header)?.[1];

  return {
    ok: status === "OK",
    ...(exit === undefined ? {} : { exitCode: Number(exit) }),
    ...(cwd === undefined ? {} : { cwd }),
    body: lines.slice(bodyStart).join("\n").replace(/\n+$/, ""),
  };
}

export function sandboxToolFileChange(slug: string, input: unknown): SandboxToolFileChange | null {
  if (slug !== "edit_file") {
    return null;
  }

  return decodeEditFileInput(input).pipe(
    Option.map(({ path, find, replace }) => ({ path, oldContent: find, newContent: replace })),
    Option.getOrNull,
  );
}

export function toolDiffPayload(change: SandboxToolFileChange): ToolDiffPayload {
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
    patch: createTwoFilesPatch(
      change.path,
      change.path,
      change.oldContent,
      change.newContent,
      "before",
      "after",
    ),
  };
}

function legacyInput(slug: string, input: unknown): unknown {
  if (!Predicate.isObject(input)) {
    return input;
  }

  if (slug === "edit_file") {
    const { find, replace, ...rest } = input;
    return { ...rest, edits: [{ oldText: find, newText: replace }] };
  }

  const action = PROCESS_ACTIONS[slug];
  return action ? { action, ...input } : input;
}

function legacyOutput(slug: string, input: unknown, result: SandboxToolResult) {
  const path = Predicate.isObject(input) && Predicate.isString(input.path) ? input.path : undefined;
  const change = sandboxToolFileChange(slug, input);

  return {
    content: result.body,
    details: {
      ...(path === undefined ? {} : { path }),
      ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
      ...(result.cwd === undefined ? {} : { cwd: result.cwd }),
      ...(change ? { diff: toolDiffPayload(change) } : {}),
    },
  };
}

const PatchInput = Schema.Struct({
  operation: Schema.Struct({
    type: Schema.Literals(["create_file", "update_file", "delete_file"]),
    path: Schema.String,
    diff: Schema.optional(Schema.String),
  }),
});
const decodePatchInput = Schema.decodeUnknownOption(PatchInput);

const PatchOutput = Schema.Struct({ status: Schema.Literals(["completed", "failed"]), output: Schema.optional(Schema.String) });
const decodePatchOutput = Schema.decodeUnknownOption(PatchOutput);

const hunkLines = (hunks: readonly string[]) => {
  const text = hunks.filter(Boolean).join("\n");
  return text ? `${text}\n` : "";
};

function patchDisplay(operation: (typeof PatchInput.Type)["operation"]): { type: "tool-write" | "tool-edit"; input: unknown; change?: SandboxToolFileChange } {
  const { path, diff = "" } = operation;
  try {
    if (operation.type === "create_file") return { type: "tool-write", input: { path, content: createdFileContent(diff) } };
    if (operation.type === "delete_file") return { type: "tool-edit", input: { path, edits: [] } };
    const edits = patchHunks(diff);
    return {
      type: "tool-edit",
      input: { path, edits },
      change: { path, oldContent: hunkLines(edits.map((edit) => edit.oldText)), newContent: hunkLines(edits.map((edit) => edit.newText)) },
    };
  } catch {
    return { type: operation.type === "create_file" ? "tool-write" : "tool-edit", input: { path } };
  }
}

function patchLegacyPart(part: ToolUIPart | Extract<UIMessage["parts"][number], { type: "dynamic-tool" }>): ToolUIPart | undefined {
  const decoded = Option.getOrUndefined(decodePatchInput(part.input));
  if (!decoded) return undefined;
  const { type, input, change } = patchDisplay(decoded.operation);
  if (part.state !== "output-available") return { ...withoutToolName(part), type, input } as ToolUIPart;
  const result = Option.getOrUndefined(decodePatchOutput(part.output));
  if (!result) return { ...withoutToolName(part), type, input } as ToolUIPart;
  if (result.status === "failed") {
    return { type, toolCallId: part.toolCallId, state: "output-error", input, errorText: result.output || "The patch could not be applied." };
  }
  return {
    type,
    toolCallId: part.toolCallId,
    state: "output-available",
    input,
    output: {
      content: result.output ?? "",
      details: { path: decoded.operation.path, ...(change ? { diff: toolDiffPayload(change) } : {}) },
    },
  };
}

const legacyPartCache = new WeakMap<object, ToolUIPart>();

function withoutToolName<T extends object>(part: T): Omit<T, "toolName"> {
  const { toolName: _toolName, ...rest } = part as T & { toolName?: unknown };
  return rest;
}

export function toLegacyToolPart(part: UIMessage["parts"][number]): UIMessage["parts"][number] {
  if (!isToolUIPart(part)) {
    return part;
  }

  const slug = part.type === "dynamic-tool" ? part.toolName : part.type.slice("tool-".length);
  const cached = legacyPartCache.get(part);
  if (cached) {
    return cached;
  }

  if (slug === PATCH_TOOL) {
    const patched = patchLegacyPart(part);
    if (!patched) return part;
    legacyPartCache.set(part, patched);
    return patched;
  }

  const legacySlug = LEGACY_TOOL_SLUGS[slug];
  if (!legacySlug) {
    return part;
  }

  const type = `tool-${legacySlug}` as const;
  const input = legacyInput(slug, part.input);
  let legacyPart: ToolUIPart;

  if (part.state !== "output-available") {
    legacyPart = { ...withoutToolName(part), type, input } as ToolUIPart;
  } else if (part.preliminary) {
    legacyPart = { type, toolCallId: part.toolCallId, state: "input-available", input };
  } else {
    const result = parseSandboxToolText(part.output);
    legacyPart = !result
      ? { ...withoutToolName(part), type, input } as ToolUIPart
      : result.ok
        ? {
            type,
            toolCallId: part.toolCallId,
            state: "output-available",
            input,
            output: legacyOutput(slug, part.input, result),
          }
        : { type, toolCallId: part.toolCallId, state: "output-error", input, errorText: result.body || "Tool failed." };
  }

  legacyPartCache.set(part, legacyPart);
  return legacyPart;
}
