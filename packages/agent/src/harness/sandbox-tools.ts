import { randomUUID } from "node:crypto";
import { posix } from "node:path";

import { toolSchemas, type ToolResult } from "@opencoredev/sandbox-sdk/tools";
import { tool, type ToolSet } from "ai";

import type { SandboxSession } from "../sandbox/handle";
import { shellQuote } from "../sandbox/shell";
import { RUN_TIMEOUT_MINUTES } from "./system-prompt";

export const OUTPUT_BYTES = 50 * 1_024;
export const READ_LINES = 2_000;
const MAX_READ_BYTES = 1_048_576;
const KEPT_RUN_OUTPUT_BYTES = 4 * 1_048_576;
const INLINE_PAYLOAD_CHARS = 32_000;
const FILE_SCRIPT_TIMEOUT_MS = 60_000;
const SAVED_OUTPUT_DIR = "/tmp/autopr-output";
const HEADER_MARK = "@@autopr-file-tool@@";

const INPUT = `const fs = require("fs");
const input = JSON.parse(Buffer.from(process.argv[1] === "-" ? fs.readFileSync(0, "utf8") : process.argv[1], "base64").toString());
const say = (header, body) => process.stdout.write("${HEADER_MARK}" + JSON.stringify(header) + "\\n" + (body || ""));
const fail = (failure) => { say({ failure }); process.exit(0); };
process.on("uncaughtException", (error) => fail(String(error.message)));
`;

const READ_SCRIPT = `${INPUT}const size = fs.statSync(input.path).size;
if (size > input.maxBytes) fail(input.path + " is " + size + " bytes, above the read_file limit of " + input.maxBytes + ". Use run with sed -n, head or grep to read part of it.");
const bytes = fs.readFileSync(input.path);
let text;
try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { fail(input.path + " is not UTF-8 text. Use run to inspect it."); }
const lines = text.split("\\n");
const shown = [];
let used = 0;
for (let index = input.offset; index < Math.min(lines.length, input.offset + input.limit); index++) {
  const line = (index + 1) + ": " + lines[index];
  used += Buffer.byteLength(line) + 1;
  if (shown.length > 0 && used > input.budget) break;
  shown.push(line);
}
const next = input.offset + shown.length;
const sha = require("crypto").createHash("sha256").update(bytes).digest("hex");
say({ sha, lines: lines.length, next: next < lines.length ? next : "end" }, shown.join("\\n"));
`;

const EDIT_SCRIPT = `${INPUT}let text;
try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(input.path)); } catch (error) { fail(error.code ? error.message : input.path + " is not UTF-8 text. Use run to change it."); }
const first = text.indexOf(input.find);
const lines = [];
for (let at = first; at !== -1 && lines.length <= 20; at = text.indexOf(input.find, at + 1)) lines.push(text.slice(0, at).split("\\n").length);
if (lines.length === 0) fail("Edit failed at " + input.path + ". find is not in the file. Read the file again and use text that is in it.");
if (lines.length > 1) fail("Edit failed at " + input.path + ". find matches on lines " + lines.join(", ") + ". Add surrounding lines to find so it matches exactly once.");
fs.writeFileSync(input.path, text.slice(0, first) + input.replace + text.slice(first + input.find.length));
say({});
`;

type NoContext = Record<string, never>;
type RunInput = { command: string; cwd?: string | undefined; timeoutMs?: number | undefined };
type ReadInput = { path: string; offset?: number | undefined; limit?: number | undefined };
type WriteInput = { path: string; content: string };
type EditInput = { path: string; find: string; replace: string };
type GuestHeader = { readonly failure: string } | { readonly sha: string; readonly lines: number; readonly next: number | "end" };

const seconds = (started: number) => `${((Date.now() - started) / 1_000).toFixed(1)}s`;

function reply(ok: boolean, started: number, body: string, options: { before?: string; after?: string; meta?: string } = {}): ToolResult {
  const status = [ok ? "OK" : "FAILED", options.before, seconds(started), options.after].filter(Boolean).join(" ");
  return { text: `${status}\noutput:\n${options.meta ?? ""}${body}` };
}

const failed = (started: number, error: unknown) => reply(false, started, error instanceof Error ? error.message : String(error));

function capText(text: string, limit: number, note = "") {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const half = Math.floor(limit / 2);
  const head = bytes.subarray(0, half).toString().replace(/\uFFFD+$/, "");
  const tail = bytes.subarray(bytes.length - half).toString().replace(/^\uFFFD+/, "");
  return `${head}\n[${bytes.length - Buffer.byteLength(head) - Buffer.byteLength(tail)} bytes cut${note}]\n${tail}`;
}

async function guest(session: SandboxSession, script: string, payload: object, signal: AbortSignal | undefined) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
  const inline = encoded.length <= INLINE_PAYLOAD_CHARS;
  const result = await session.sdk.run(`env -u NODE_OPTIONS node -e ${shellQuote(script)} ${inline ? encoded : "-"}`, {
    cwd: "/",
    timeoutMs: FILE_SCRIPT_TIMEOUT_MS,
    maxOutputBytes: 4 * OUTPUT_BYTES,
    ...(inline ? {} : { stdin: encoded }),
    ...(signal ? { signal } : {}),
  });
  const start = result.stdout.indexOf(HEADER_MARK) + HEADER_MARK.length;
  const newline = result.stdout.indexOf("\n", start);
  if (result.exitCode !== 0 || start < HEADER_MARK.length || newline < 0) {
    throw new Error(`The file operation failed: ${(result.stderr || result.stdout).trim().slice(-2_000) || (result.timedOut ? "it timed out or was cancelled" : `exit code ${result.exitCode}`)}`);
  }
  return { header: JSON.parse(result.stdout.slice(start, newline)) as GuestHeader, body: result.stdout.slice(newline + 1) };
}

export function sandboxTools(session: SandboxSession, access: "read" | "write"): ToolSet {
  const resolve = (path = ".") => posix.resolve(session.workDir, path);
  const text = { toModelOutput: ({ output }: { output: ToolResult }) => ({ type: "text" as const, value: output.text }) };

  const run = tool<RunInput, ToolResult, NoContext>({
    description: `Run a noninteractive shell command and wait up to ${RUN_TIMEOUT_MINUTES} minutes for it to exit. cwd defaults to the repository; cwd and exports do not carry over to the next call. Do not use it for servers or watchers; use start_process.`,
    inputSchema: toolSchemas.run,
    ...text,
    execute: async (input, { abortSignal }): Promise<ToolResult> => {
      const started = Date.now();
      const cwd = resolve(input.cwd);
      const limit = RUN_TIMEOUT_MINUTES * 60_000;
      try {
        const result = await session.sdk.run(input.command, {
          cwd,
          timeoutMs: Math.min(input.timeoutMs ?? limit, limit),
          maxOutputBytes: KEPT_RUN_OUTPUT_BYTES,
          ...(abortSignal ? { signal: abortSignal } : {}),
        });
        const { output } = result;
        const budget = OUTPUT_BYTES - 512;
        const path = `${SAVED_OUTPUT_DIR}/run-${randomUUID()}.log`;
        const saved = Buffer.byteLength(output) > budget && !abortSignal?.aborted ? await session.sdk.files.write(path, output).then(() => path, () => undefined) : undefined;
        const ending = result.timedOut
          ? abortSignal?.aborted
            ? "\nAborted. The command was cancelled and terminated. Retry only if it is still needed."
            : "\nTimed out. The command ran past its limit and was terminated. Use start_process for servers and watchers."
          : result.ok ? "" : `\nCommand exited with status ${result.exitCode}. Inspect the output and correct the command before retrying.`;
        const body = capText(output, budget, saved ? `; the output is saved in ${saved}, search it with run` : "");
        return reply(result.ok, started, `${body}${ending}`, { before: `exit=${result.exitCode}`, after: `cwd=${cwd}` });
      } catch (error) {
        return failed(started, error);
      }
    },
  });

  const read_file = tool<ReadInput, ToolResult, NoContext>({
    description: `Read up to ${READ_LINES} numbered lines of a UTF-8 file from offset, a zero-based line index; pass limit to read fewer. Returns the file's SHA-256, its line count and the nextOffset to continue from.`,
    inputSchema: toolSchemas.read_file,
    ...text,
    execute: async (input, { abortSignal }): Promise<ToolResult> => {
      const started = Date.now();
      const path = resolve(input.path);
      try {
        const read = await guest(session, READ_SCRIPT, { path, offset: input.offset ?? 0, limit: input.limit ?? READ_LINES, budget: OUTPUT_BYTES - 600, maxBytes: MAX_READ_BYTES }, abortSignal);
        const { header } = read;
        if ("failure" in header) return reply(false, started, header.failure);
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
      const path = resolve(input.path);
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
      const path = resolve(input.path);
      try {
        const { header } = await guest(session, EDIT_SCRIPT, { path, find: input.find, replace: input.replace }, abortSignal);
        return "failure" in header ? reply(false, started, header.failure) : reply(true, started, "One exact match replaced.");
      } catch (error) {
        return failed(started, error);
      }
    },
  });

  return { run, read_file, write_file, edit_file };
}
