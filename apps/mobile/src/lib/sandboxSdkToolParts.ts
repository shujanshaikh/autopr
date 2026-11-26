/**
 * Maps `@opencoredev/sandbox-sdk` tool parts onto the legacy Autopr tool they
 * render as, kept in step with the web thread. Threads keep both generations
 * of parts, so the rest of the app only knows the legacy shapes.
 */

const LEGACY_TOOL_SLUGS: Record<string, string> = {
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

type MessagePart = Record<string, unknown> & { type: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a sandbox SDK tool output (`{ text }`); null for any other output. */
export function parseSandboxToolText(output: unknown): SandboxToolResult | null {
  if (!isRecord(output) || typeof output.text !== "string") return null;

  const lines = output.text.split("\n");
  const header = lines[0] ?? "";
  const status = /^(OK|FAILED)\b/.exec(header)?.[1];
  if (!status || lines[1] !== "output:") return null;

  let bodyStart = 2;
  while (bodyStart < lines.length && METADATA_LINE.test(lines[bodyStart] ?? "")) bodyStart += 1;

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
  if (!isRecord(input) || typeof input.path !== "string") return null;
  if (slug === "write_file" && typeof input.content === "string") {
    return { path: input.path, oldContent: null, newContent: input.content, status: "added" };
  }
  if (slug === "edit_file" && typeof input.find === "string" && typeof input.replace === "string") {
    return { path: input.path, oldContent: input.find, newContent: input.replace, status: "modified" };
  }
  return null;
}

function patchLines(content: string) {
  if (!content) return [];
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** A single-hunk patch replacing the old snippet with the new one. */
function replacementPatch(change: SandboxToolFileChange) {
  const oldLines = patchLines(change.oldContent ?? "");
  const newLines = patchLines(change.newContent);
  return [
    `--- ${change.oldContent === null ? "/dev/null" : `a/${change.path}`}`,
    `+++ b/${change.path}`,
    `@@ -${oldLines.length ? 1 : 0},${oldLines.length} +1,${newLines.length} @@`,
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ].join("\n");
}

function legacyInput(slug: string, input: unknown) {
  if (!isRecord(input)) return input;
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
      ...(change
        ? {
            diff: {
              renderer: "pierre",
              fileName: change.path,
              status: change.status,
              oldContent: change.oldContent,
              newContent: change.newContent,
              patch: replacementPatch(change),
            },
          }
        : {}),
    },
  };
}

/**
 * Maps a sandbox SDK tool part onto the legacy tool it renders as; other parts
 * pass through. A preliminary (still streaming) result reads as running, and a
 * FAILED result reads as a tool error.
 */
export function toLegacyToolPart(part: MessagePart): MessagePart {
  const slug = part.type.startsWith("tool-") ? part.type.slice("tool-".length) : "";
  const legacySlug = LEGACY_TOOL_SLUGS[slug];
  if (!legacySlug) return part;

  const type = `tool-${legacySlug}`;
  const input = legacyInput(slug, part.input);
  if (part.state !== "output-available") return { ...part, type, input };
  const { output, preliminary, ...rest } = part;
  if (preliminary === true) return { ...rest, type, input, state: "input-available" };

  const result = parseSandboxToolText(output);
  if (!result) return { ...part, type, input };
  if (!result.ok) {
    return { ...rest, type, input, state: "output-error", errorText: result.body || "Tool failed." };
  }
  return { ...rest, type, input, output: legacyOutput(slug, part.input, result) };
}
