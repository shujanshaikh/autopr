import { randomUUID } from "node:crypto";
import { posix } from "node:path";

import { SandboxError } from "@opencoredev/sandbox-sdk";
import { toolSchemas, type ToolResult } from "@opencoredev/sandbox-sdk/tools";
import { tool, type ToolSet } from "ai";

import type { SandboxSession } from "../sandbox/handle";
import { shellQuote } from "../sandbox/shell";
import { RUN_TIMEOUT_MINUTES } from "./system-prompt";

export const OUTPUT_BYTES = 50 * 1_024;
export const READ_LINES = 2_000;
const MAX_READ_BYTES = 1_048_576;
const KEPT_RUN_OUTPUT_BYTES = 4 * 1_048_576;
const INLINE_PAYLOAD_CHARS = 48_000;
const FILE_SCRIPT_TIMEOUT_MS = 60_000;
const SAVED_OUTPUT_DIR = "/tmp/autopr-output";

const INPUT = `const fs = require("fs");
const input = JSON.parse(Buffer.from(process.argv[1] === "-" ? fs.readFileSync(0, "utf8") : process.argv[1], "base64").toString());
const say = (header, body) => process.stdout.write(JSON.stringify(header) + "\\n" + (body || ""));
const fail = (error) => { say({ error: error.code === "ENOENT" ? "missing" : error.code === "EISDIR" ? "directory" : "unreadable", message: String(error.message) }); process.exit(0); };
`;

const READ_SCRIPT = `${INPUT}let stat;
try { stat = fs.statSync(input.path); } catch (error) { fail(error); }
if (stat.isDirectory()) fail({ code: "EISDIR" });
if (stat.size > input.maxBytes) { say({ error: "large", size: stat.size }); process.exit(0); }
const bytes = fs.readFileSync(input.path);
const sha = require("crypto").createHash("sha256").update(bytes).digest("hex");
let text;
try {
  text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\\0")) throw new Error("binary");
} catch { say({ binary: true, size: bytes.length, sha }); process.exit(0); }
const lines = text.split("\\n");
const shown = [];
let used = 0;
for (let index = input.offset; index < Math.min(lines.length, input.offset + input.limit); index++) {
  const line = (index + 1) + ": " + lines[index];
  const size = Buffer.byteLength(line) + 1;
  if (shown.length > 0 && used + size > input.budget) break;
  shown.push(line);
  used += size;
}
const next = input.offset + shown.length;
say({ sha, lines: lines.length, next: next < lines.length ? next : "end" }, shown.join("\\n"));
`;

const EDIT_SCRIPT = `${INPUT}let bytes;
try { bytes = fs.readFileSync(input.path); } catch (error) { fail(error); }
let text;
try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { say({ error: "binary" }); process.exit(0); }
const first = text.indexOf(input.find);
const lines = [];
for (let at = first; at !== -1 && lines.length <= 20; at = text.indexOf(input.find, at + 1)) lines.push(text.slice(0, at).split("\\n").length);
if (lines.length !== 1) { say({ error: "match", lines }); process.exit(0); }
fs.writeFileSync(input.path, text.slice(0, first) + input.replace + text.slice(first + input.find.length));
say({ ok: true });
`;

type GuestFailure = { readonly error: "missing" | "directory" | "unreadable" | "large" | "binary" | "match"; readonly message?: string; readonly size?: number; readonly lines?: readonly number[] };
type ReadHeader = GuestFailure | { readonly binary: true; readonly size: number; readonly sha: string } | { readonly sha: string; readonly lines: number; readonly next: number | "end" };

type NoContext = Record<string, never>;
type RunInput = { command: string; cwd?: string | undefined; timeoutMs?: number | undefined };
type ReadInput = { path: string; offset?: number | undefined; limit?: number | undefined };
type WriteInput = { path: string; content: string };
type EditInput = { path: string; find: string; replace: string };

const isFailure = (header: object): header is GuestFailure => "error" in header;

const seconds = (started: number) => `${((Date.now() - started) / 1_000).toFixed(1)}s`;

function reply(ok: boolean, started: number, body: string, options: { before?: string; after?: string; meta?: string } = {}): ToolResult {
  const status = [ok ? "OK" : "FAILED", options.before, seconds(started), options.after].filter(Boolean).join(" ");
  return { text: `${status}\noutput:\n${options.meta ?? ""}${body}` };
}

function failed(started: number, error: unknown): ToolResult {
  if (error instanceof SandboxError) return reply(false, started, `${error.message}\ncode=${error.code} retryable=${error.retryable}\nNext: ${error.hint}`);
  return reply(false, started, error instanceof Error ? error.message : "Tool failed. An unexpected error occurred; retry the call.");
}

function capText(text: string, limit: number, note = "") {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const half = Math.floor(limit / 2);
  const head = bytes.subarray(0, half).toString().replace(/�+$/, "");
  const tail = bytes.subarray(bytes.length - half).toString().replace(/^�+/, "");
  return `${head}\n[${bytes.length - Buffer.byteLength(head) - Buffer.byteLength(tail)} bytes cut${note}]\n${tail}`;
}

function guestFailure(path: string, failure: GuestFailure) {
  switch (failure.error) {
    case "missing":
      return `No file exists at ${path}.`;
    case "directory":
      return `${path} is a directory. Use run with ls or git ls-files to list it.`;
    case "large":
      return `${path} is ${failure.size} bytes, above the ${MAX_READ_BYTES}-byte limit for read_file. Use run with sed -n, head or grep to read part of it.`;
    case "binary":
      return `${path} is not UTF-8 text. Use run to inspect or change it.`;
    case "match":
      return failure.lines?.length
        ? `Edit failed at ${path}. find matches on lines ${failure.lines.join(", ")}. Add surrounding lines to find so it matches exactly once.`
        : `Edit failed at ${path}. find is not in the file. Read the file again and use text that is in it.`;
    case "unreadable":
      return `Could not open ${path}: ${failure.message ?? "unknown error"}`;
  }
}

async function guest(session: SandboxSession, script: string, payload: object, signal: AbortSignal | undefined) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
  const inline = encoded.length <= INLINE_PAYLOAD_CHARS;
  const result = await session.sdk.run(`node -e ${shellQuote(script)} ${inline ? encoded : "-"}`, {
    cwd: "/",
    timeoutMs: FILE_SCRIPT_TIMEOUT_MS,
    maxOutputBytes: 4 * OUTPUT_BYTES,
    ...(inline ? {} : { stdin: encoded }),
    ...(signal ? { signal } : {}),
  });
  const newline = result.stdout.indexOf("\n");
  if (result.timedOut) throw new Error(signal?.aborted ? "Aborted. The file operation was cancelled." : "The file operation timed out. Retry it.");
  if (result.exitCode !== 0 || newline < 0) {
    const detail = (result.stderr || result.stdout).trim().slice(-2_000);
    throw new Error(`The file operation failed${detail ? `: ${detail}` : ` with exit code ${result.exitCode}`}`);
  }
  return { header: JSON.parse(result.stdout.slice(0, newline)) as object, body: result.stdout.slice(newline + 1) };
}

async function saveOutput(session: SandboxSession, output: string) {
  const path = `${SAVED_OUTPUT_DIR}/run-${randomUUID()}.log`;
  try {
    await session.sdk.files.write(path, output);
    return path;
  } catch {
    return undefined;
  }
}

export function sandboxTools(session: SandboxSession, access: "read" | "write"): ToolSet {
  const root = posix.resolve(session.workDir);
  const within = (path = ".") => {
    const resolved = posix.resolve(root, path);
    return resolved === root || resolved.startsWith(root === "/" ? "/" : `${root}/`) ? resolved : undefined;
  };
  const outside = (started: number, path: string | undefined) =>
    reply(false, started, `${path ?? "."} is outside ${root}. Use a path inside the repository, or run for anything else on the machine.`);
  const text = { toModelOutput: ({ output }: { output: ToolResult }) => ({ type: "text" as const, value: output.text }) };

  const run = tool<RunInput, ToolResult, NoContext>({
    description: `Run a noninteractive shell command and wait up to ${RUN_TIMEOUT_MINUTES} minutes for it to exit. cwd defaults to the repository; cwd and exports do not carry over to the next call. Do not use it for servers or watchers; use start_process.`,
    inputSchema: toolSchemas.run,
    ...text,
    execute: async (input, { abortSignal }): Promise<ToolResult> => {
      const started = Date.now();
      const cwd = within(input.cwd);
      if (!cwd) return outside(started, input.cwd);
      const limit = RUN_TIMEOUT_MINUTES * 60_000;
      try {
        const result = await session.sdk.run(input.command, {
          cwd,
          timeoutMs: Math.min(input.timeoutMs ?? limit, limit),
          maxOutputBytes: KEPT_RUN_OUTPUT_BYTES,
          ...(abortSignal ? { signal: abortSignal } : {}),
        });
        const output = result.truncated ? `[Earlier output was dropped.]\n${result.output}` : result.output;
        const budget = OUTPUT_BYTES - 512;
        const saved = Buffer.byteLength(output) > budget ? await saveOutput(session, output) : undefined;
        const ending = result.timedOut
          ? abortSignal?.aborted
            ? "\nAborted. The command was cancelled and terminated. Retry only if it is still needed."
            : "\nTimed out. The command ran past its limit and was terminated. Use start_process for servers and watchers."
          : result.ok ? "" : `\nCommand exited with status ${result.exitCode}. Inspect the output and correct the command before retrying.`;
        const body = capText(output, budget, saved ? `; the full output is in ${saved}, search it with run` : "");
        return reply(result.ok, started, `${body}${ending}`, { before: `exit=${result.exitCode}`, after: `cwd=${cwd}` });
      } catch (error) {
        return failed(started, error);
      }
    },
  });

  const read_file = tool<ReadInput, ToolResult, NoContext>({
    description: `Read up to ${READ_LINES} numbered lines of a UTF-8 file from offset, a zero-based line index; pass limit to read fewer. Returns the file's SHA-256, its line count and the nextOffset to continue from. Do not use it for directories or binary files.`,
    inputSchema: toolSchemas.read_file,
    ...text,
    execute: async (input, { abortSignal }): Promise<ToolResult> => {
      const started = Date.now();
      const path = within(input.path);
      if (!path) return outside(started, input.path);
      try {
        const offset = input.offset ?? 0;
        const read = await guest(session, READ_SCRIPT, { path, offset, limit: input.limit ?? READ_LINES, budget: OUTPUT_BYTES - 600, maxBytes: MAX_READ_BYTES }, abortSignal);
        const header = read.header as ReadHeader;
        if (isFailure(header)) return reply(false, started, guestFailure(input.path, header));
        if ("binary" in header) return reply(true, started, `binary file; size=${header.size} bytes; sha=${header.sha}. Use run to inspect it.`);
        const more = header.next === "end" ? "" : "[more lines; use read_file with nextOffset as offset]";
        return reply(true, started, `${capText(read.body, OUTPUT_BYTES - 600)}\n${more}`, {
          meta: `sha=${header.sha} lines=${header.lines} nextOffset=${header.next}\n`,
        });
      } catch (error) {
        return failed(started, error);
      }
    },
  });

  if (access === "read") return { run, read_file };

  const write_file = tool<WriteInput, ToolResult, NoContext>({
    description: "Create or replace a UTF-8 file, creating missing folders. Do not use it for a small change to an existing file; use edit_file.",
    inputSchema: toolSchemas.write_file,
    ...text,
    execute: async (input): Promise<ToolResult> => {
      const started = Date.now();
      const path = within(input.path);
      if (!path) return outside(started, input.path);
      try {
        await session.sdk.files.write(path, input.content);
        return reply(true, started, "File written.");
      } catch (error) {
        return failed(started, error);
      }
    },
  });

  const edit_file = tool<EditInput, ToolResult, NoContext>({
    description: "Replace exactly one literal match of find with replace. Include surrounding lines when the snippet repeats.",
    inputSchema: toolSchemas.edit_file,
    ...text,
    execute: async (input, { abortSignal }): Promise<ToolResult> => {
      const started = Date.now();
      const path = within(input.path);
      if (!path) return outside(started, input.path);
      try {
        const { header } = await guest(session, EDIT_SCRIPT, { path, find: input.find, replace: input.replace }, abortSignal);
        return isFailure(header) ? reply(false, started, guestFailure(input.path, header)) : reply(true, started, "One exact match replaced.");
      } catch (error) {
        return failed(started, error);
      }
    },
  });

  return { run, read_file, write_file, edit_file };
}
