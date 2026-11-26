import { createTwoFilesPatch } from "diff";
import { isToolUIPart, type ToolUIPart, type UIMessage } from "ai";

import type { ToolDiffPayload } from "@/components/ai-elements/tool";

/**
 * The Autopr tool each `@opencoredev/sandbox-sdk` tool renders as. Threads keep
 * both generations of parts, so the UI only knows the legacy shapes and new
 * parts are mapped onto them here.
 */
const LEGACY_TOOL_SLUGS: Record<string, "bash" | "read" | "write" | "edit" | "process"> = {
  run: "bash",
  read_file: "read",
  write_file: "write",
  edit_file: "edit",
  start_process: "process",
  process_logs: "process",
  stop_process: "process",
};

const PROCESS_ACTIONS: Record<string, string> = {
  start_process: "start",
  process_logs: "logs",
  stop_process: "stop",
};

const MAX_DIFF_SOURCE_CHARS = 2 * 1024 * 1024;

/** Metadata lines the SDK puts between `output:` and the body. */
const METADATA_LINE =
  /^(?:sha=\S+ lines=\d+ nextOffset=\S+|name=\S+ cursor=\d+ use=process_logs|cursor=\d+ more=(?:true|false))$/;

export type SandboxToolResult = {
  ok: boolean;
  exitCode?: number;
  cwd?: string;
  /** Output without the status header and metadata lines. */
  body: string;
};

export type SandboxToolFileChange = {
  path: string;
  /** Null when the previous file content is unknown. */
  oldContent: string | null;
  newContent: string;
  status: "added" | "modified";
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a sandbox SDK tool output (`{ text }`); null for any other output. */
export function parseSandboxToolText(output: unknown): SandboxToolResult | null {
  if (!isRecord(output) || typeof output.text !== "string") {
    return null;
  }

  const lines = output.text.split("\n");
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

/** The file change a write_file or edit_file call describes, from its input alone. */
export function sandboxToolFileChange(slug: string, input: unknown): SandboxToolFileChange | null {
  if (!isRecord(input) || typeof input.path !== "string") {
    return null;
  }

  if (slug === "write_file" && typeof input.content === "string") {
    return { path: input.path, oldContent: null, newContent: input.content, status: "added" };
  }

  if (slug === "edit_file" && typeof input.find === "string" && typeof input.replace === "string") {
    return { path: input.path, oldContent: input.find, newContent: input.replace, status: "modified" };
  }

  return null;
}

function toolDiffPayload(change: SandboxToolFileChange): ToolDiffPayload {
  const base = {
    renderer: "pierre" as const,
    fileName: change.path,
    status: change.status,
    oldContent: change.oldContent,
    newContent: change.newContent,
  };

  if ((change.oldContent?.length ?? 0) + change.newContent.length > MAX_DIFF_SOURCE_CHARS) {
    return { ...base, patch: "", patchOmitted: true };
  }

  return {
    ...base,
    patch: createTwoFilesPatch(
      change.path,
      change.path,
      change.oldContent ?? "",
      change.newContent,
      "before",
      "after",
    ),
  };
}

function legacyInput(slug: string, input: unknown): unknown {
  if (!isRecord(input)) {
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
  const path = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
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

const legacyPartCache = new WeakMap<object, ToolUIPart>();

/**
 * Maps a sandbox SDK tool part onto the legacy tool it renders as; other parts
 * pass through. A preliminary (still streaming) result reads as running, and a
 * FAILED result reads as a tool error.
 */
export function toLegacyToolPart(part: UIMessage["parts"][number]): UIMessage["parts"][number] {
  if (!isToolUIPart(part) || part.type === "dynamic-tool") {
    return part;
  }

  const slug = part.type.slice("tool-".length);
  const legacySlug = LEGACY_TOOL_SLUGS[slug];
  if (!legacySlug) {
    return part;
  }

  const cached = legacyPartCache.get(part);
  if (cached) {
    return cached;
  }

  const type = `tool-${legacySlug}` as const;
  const input = legacyInput(slug, part.input);
  let legacyPart: ToolUIPart;

  if (part.state !== "output-available") {
    legacyPart = { ...part, type, input };
  } else if (part.preliminary) {
    legacyPart = { type, toolCallId: part.toolCallId, state: "input-available", input };
  } else {
    const result = parseSandboxToolText(part.output);
    legacyPart = !result
      ? { ...part, type, input }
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
