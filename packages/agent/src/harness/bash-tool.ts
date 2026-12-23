import { randomUUID } from "node:crypto";

import { Effect, Option, Schema } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { sdkCall } from "../sandbox/sdk-attach";
import { shellQuote } from "../sandbox/shell";
import { toolInput } from "../tool";
import { machinePath, OUTPUT_BYTES, OUTPUT_LINES } from "./guest";
import { ToolFailed, type MachineTool } from "./machine-tool";

const MAX_MINUTES = 10;
const KEPT_OUTPUT_BYTES = 4 * 1_048_576;
const OUTPUT_DIR = "/tmp/autopr-output";
const INLINE_PAYLOAD_CHARS = 32_000;
const TIMEOUT_GRACE_MS = 5_000;

const BashInput = Schema.Struct({
  command: Schema.String.annotate({ description: "The command to run" }),
  cwd: Schema.optional(Schema.String.annotate({ description: "Directory to run it in, by default the repository" })),
  timeout: Schema.optional(Schema.Finite.annotate({ description: `Seconds to wait before the command is stopped, at most and by default ${MAX_MINUTES * 60}` })),
});

const BashHeader = Schema.Struct({
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  notice: Schema.optional(Schema.String),
  cut: Schema.Boolean,
  saved: Schema.Boolean,
  saveError: Schema.optional(Schema.String),
});

const decodeBashHeader = Schema.decodeUnknownOption(Schema.fromJsonString(BashHeader));

const BASH_RUNNER = String.raw`const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawn } = require("child_process");
const input = JSON.parse(Buffer.from(process.argv[1] === "-" ? fs.readFileSync(0, "utf8") : process.argv[1], "base64").toString("utf8"));
const env = { ...process.env };
delete env.AUTOPR_NODE_OPTIONS;
delete env.AUTOPR_HAS_NODE_OPTIONS;
if (process.env.AUTOPR_HAS_NODE_OPTIONS === "1") env.NODE_OPTIONS = process.env.AUTOPR_NODE_OPTIONS || "";
const limit = input.keptBytes;
const headLimit = Math.ceil(limit / 2);
const tailLimit = limit - headLimit;
const headParts = [];
let headBytes = 0;
let tailParts = [];
let tailHead = 0;
let tailBytes = 0;
let total = 0;
const add = (buf) => {
  if (!buf.length) return;
  total += buf.length;
  let rest = buf;
  if (headBytes < headLimit) {
    const take = Math.min(buf.length, headLimit - headBytes);
    headParts.push(take === buf.length ? buf : Buffer.from(buf.subarray(0, take)));
    headBytes += take;
    rest = take === buf.length ? null : buf.subarray(take);
  }
  if (!rest || !rest.length || tailLimit <= 0) return;
  if (rest.length >= tailLimit) {
    tailParts = [Buffer.from(rest.subarray(rest.length - tailLimit))];
    tailHead = 0;
    tailBytes = tailLimit;
    return;
  }
  tailParts.push(Buffer.from(rest));
  tailBytes += rest.length;
  while (tailBytes > tailLimit && tailHead < tailParts.length) {
    const first = tailParts[tailHead];
    const extra = tailBytes - tailLimit;
    if (first.length <= extra) {
      tailBytes -= first.length;
      tailParts[tailHead] = undefined;
      tailHead += 1;
    } else {
      tailParts[tailHead] = first.subarray(extra);
      tailBytes -= extra;
    }
  }
  if (tailHead > 1024 && tailHead * 2 >= tailParts.length) {
    tailParts = tailParts.slice(tailHead);
    tailHead = 0;
  }
};
const collect = () => {
  const head = headParts.length ? Buffer.concat(headParts, headBytes) : Buffer.alloc(0);
  const tailList = [];
  for (let i = tailHead; i < tailParts.length; i += 1) if (tailParts[i]) tailList.push(tailParts[i]);
  const tail = tailList.length ? Buffer.concat(tailList, tailBytes) : Buffer.alloc(0);
  if (total <= limit) return { text: Buffer.concat([head, tail]).toString("utf8"), cut: false };
  const headText = new TextDecoder().decode(head, { stream: true });
  let start = 0;
  while (start < tail.length && (tail[start] & 192) === 128) start += 1;
  const tailText = tail.subarray(start).toString("utf8");
  const omitted = Math.max(1, total - Buffer.byteLength(headText) - Buffer.byteLength(tailText));
  return { text: headText + "\n[" + omitted + " bytes cut]\n" + tailText, cut: true };
};
const tailOf = (output) => {
  const lines = output.replace(/\n$/, "").split("\n");
  let start = lines.length;
  let used = 0;
  while (start > 0 && lines.length - start < input.outputLines) {
    used += Buffer.byteLength(lines[start - 1]) + 1;
    if (used > input.outputBytes) break;
    start -= 1;
  }
  if (start === lines.length) {
    const text = Buffer.from(lines[lines.length - 1]).subarray(-input.outputBytes).toString("utf8").replace(/^\uFFFD+/, "");
    return { text, notice: "Showing the last " + (input.outputBytes / 1024) + " KB of line " + lines.length };
  }
  if (start === 0) return { text: lines.join("\n") };
  return { text: lines.slice(start).join("\n"), notice: "Showing lines " + (start + 1) + "-" + lines.length + " of " + lines.length };
};
const descendants = (root) => {
  const children = new Map();
  const link = (pid, ppid) => {
    const list = children.get(ppid);
    if (list) list.push(pid); else children.set(ppid, [pid]);
  };
  try {
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync("/proc/" + name + "/stat", "utf8");
        const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        if (Number.isInteger(ppid)) link(Number(name), ppid);
      } catch {}
    }
  } catch {
    try {
      const table = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
      for (const row of table.split("\n")) {
        const parts = row.trim().split(/\s+/);
        if (parts.length === 2) link(Number(parts[0]), Number(parts[1]));
      }
    } catch {}
  }
  const found = [];
  const queue = [root];
  while (queue.length) {
    for (const pid of children.get(queue.shift()) || []) {
      found.push(pid);
      queue.push(pid);
    }
  }
  return found;
};
const send = (pid, sig) => { try { process.kill(pid, sig); } catch {} };
const killTree = (root) => {
  if (!root) return;
  const first = descendants(root);
  send(-root, "SIGSTOP");
  send(root, "SIGSTOP");
  for (const pid of first) send(pid, "SIGSTOP");
  const all = new Set([...first, ...descendants(root), root]);
  send(-root, "SIGKILL");
  for (const pid of all) send(pid, "SIGKILL");
};
const guarded = '(read -r <&3 || kill -KILL -- -$$) >/dev/null 2>&1 & exec 3<&-; exec bash -c "$1"';
const child = spawn("bash", ["-c", guarded, "bash", input.command], { env, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"] });
const guard = child.stdio[3];
guard.on("error", () => {});
guard.unref();
child.stdout.on("data", add);
child.stderr.on("data", add);
const onSignal = () => { killTree(child.pid); process.exit(143); };
process.on("SIGTERM", onSignal);
process.on("SIGINT", onSignal);
let timedOut = false;
let done = false;
let killFallback;
const finish = (code, signal) => {
  if (done) return;
  done = true;
  clearTimeout(timer);
  if (killFallback) clearTimeout(killFallback);
  const { text: output, cut } = collect();
  const { text, notice } = tailOf(output);
  let saved = false;
  let saveError;
  if (notice) {
    try {
      fs.mkdirSync(path.dirname(input.outputPath), { recursive: true });
      fs.writeFileSync(input.outputPath, output, "utf8");
      saved = true;
    } catch (error) {
      saveError = String(error && error.message ? error.message : error);
    }
  }
  const sigNum = signal && os.constants.signals[signal];
  const exitCode = timedOut ? null : code !== null ? code : sigNum ? 128 + sigNum : null;
  const header = { exitCode, timedOut, cut, saved, ...(notice ? { notice } : {}), ...(saveError ? { saveError } : {}) };
  process.stdout.write(input.marker + JSON.stringify(header) + "\n" + text, () => process.exit(0));
};
const timer = setTimeout(() => {
  timedOut = true;
  killTree(child.pid);
  killFallback = setTimeout(() => {
    child.stdout.destroy();
    child.stderr.destroy();
    finish(null, null);
  }, 500);
  killFallback.unref();
}, input.timeoutMs);
child.on("error", (error) => {
  add(Buffer.from(String(error && error.message ? error.message : error) + "\n"));
  finish(127, null);
});
let open = 3;
const releaseGuard = () => { if (--open === 0) guard.end("done\n"); };
child.once("exit", releaseGuard);
child.stdout.once("close", releaseGuard);
child.stderr.once("close", releaseGuard);
child.on("close", (code, signal) => finish(code, signal));
`;

export function outputTail(output: string) {
  const lines = output.replace(/\n$/, "").split("\n");
  let start = lines.length;
  let used = 0;
  while (start > 0 && lines.length - start < OUTPUT_LINES) {
    used += Buffer.byteLength(lines[start - 1]!) + 1;
    if (used > OUTPUT_BYTES) break;
    start -= 1;
  }
  if (start === lines.length) {
    const tail = Buffer.from(lines.at(-1)!).subarray(-OUTPUT_BYTES).toString().replace(/^\uFFFD+/, "");
    return { text: tail, notice: `Showing the last ${OUTPUT_BYTES / 1_024} KB of line ${lines.length}` };
  }
  if (start === 0) return { text: lines.join("\n") };
  return { text: lines.slice(start).join("\n"), notice: `Showing lines ${start + 1}-${lines.length} of ${lines.length}` };
}

const savedNotice = (path: string, cut: boolean) =>
  cut
    ? `. The output passed ${KEPT_OUTPUT_BYTES / 1_048_576} MB, so part of it is missing from these counts and from the saved output: ${path}. To keep all of it, run the command again with its output redirected to a file`
    : `. Full output: ${path}`;

const saveOutput = (session: SandboxSession, output: string, cut: boolean) => {
  const path = `${session.local?.outputDir ?? OUTPUT_DIR}/bash-${randomUUID()}.log`;
  return sdkCall(session.sandbox.id, () => session.sdk.files.write(path, output)).pipe(
    Effect.as(savedNotice(path, cut)),
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not save a command's full output", error), "")),
  );
};

const finishCommand = Effect.fnUntraced(function* (
  text: string,
  notice: string | undefined,
  suffix: string,
  ok: boolean,
  timedOut: boolean,
  exitCode: number | null,
  seconds: number,
) {
  const shown = [text, notice ? `[${notice}${suffix}]` : undefined];
  if (ok) return shown.filter(Boolean).join("\n\n");
  const ending = timedOut
    ? `The command timed out after ${seconds} seconds and was stopped. Use start_process for servers and watchers.`
    : `The command exited with code ${exitCode}.`;
  return yield* new ToolFailed({ message: [...shown, ending].filter(Boolean).join("\n\n") });
});

const parseRunnerOutput = (stdout: string, marker: string) => {
  const at = stdout.indexOf(marker);
  if (at < 0) return Option.none();
  const start = at + marker.length;
  const newline = stdout.indexOf("\n", start);
  if (newline < 0) return Option.none();
  return Option.map(decodeBashHeader(stdout.slice(start, newline)), (header) => ({
    header,
    text: stdout.slice(newline + 1),
  }));
};

const runInSandbox = Effect.fnUntraced(function* (
  session: SandboxSession,
  command: string,
  cwd: string,
  seconds: number,
) {
  const id = randomUUID();
  const outputPath = `${OUTPUT_DIR}/bash-${id}.log`;
  const marker = `@@autopr-bash-${id}@@`;
  const timeoutMs = Math.ceil(seconds * 1_000);
  const encoded = Buffer.from(JSON.stringify({
    command,
    marker,
    outputPath,
    timeoutMs,
    outputBytes: OUTPUT_BYTES,
    outputLines: OUTPUT_LINES,
    keptBytes: KEPT_OUTPUT_BYTES,
  })).toString("base64");
  const inline = encoded.length <= INLINE_PAYLOAD_CHARS;
  const wrapped = `AUTOPR_NODE_OPTIONS="\${NODE_OPTIONS-}" AUTOPR_HAS_NODE_OPTIONS="\${NODE_OPTIONS+1}" env -u NODE_OPTIONS node -e ${shellQuote(BASH_RUNNER)} ${inline ? encoded : "-"}`;
  const result = yield* sdkCall(session.sandbox.id, (signal) => session.sdk.run(wrapped, {
    cwd,
    timeoutMs: timeoutMs + TIMEOUT_GRACE_MS,
    maxOutputBytes: 2 * OUTPUT_BYTES,
    signal,
    ...(inline ? {} : { stdin: encoded }),
  }));
  const parsed = parseRunnerOutput(result.stdout, marker);
  if (Option.isNone(parsed)) {
    if (!result.timedOut && !result.stdout.includes(marker) && (result.exitCode === 126 || result.exitCode === 127)) {
      return yield* runDirect(session, command, cwd, seconds);
    }
    const { text, notice } = outputTail(result.output);
    return yield* finishCommand(text, notice, "", result.ok, result.timedOut, result.exitCode, seconds);
  }
  const { header, text } = parsed.value;
  let suffix = "";
  if (header.notice) {
    if (header.saved) suffix = savedNotice(outputPath, header.cut);
    else yield* Effect.logWarning("Could not save a command's full output", header.saveError ?? "unknown error");
  }
  const ok = !header.timedOut && header.exitCode === 0;
  return yield* finishCommand(text, header.notice, suffix, ok, header.timedOut, header.exitCode, seconds);
});

const runDirect = Effect.fnUntraced(function* (
  session: SandboxSession,
  command: string,
  cwd: string,
  seconds: number,
) {
  const result = yield* sdkCall(session.sandbox.id, (signal) => session.sdk.run(command, {
    cwd,
    timeoutMs: Math.ceil(seconds * 1_000),
    maxOutputBytes: KEPT_OUTPUT_BYTES,
    signal,
  }));
  const { text, notice } = outputTail(result.output);
  const suffix = notice ? yield* saveOutput(session, result.output, result.truncated) : "";
  return yield* finishCommand(text, notice, suffix, result.ok, result.timedOut, result.exitCode, seconds);
});

export const bashTool = (session: SandboxSession): MachineTool<typeof BashInput.Type> => ({
  name: "bash",
  description: `Run a bash command in the repository and wait for it to exit and close its output streams. Redirect both stdout and stderr for background jobs to avoid a timeout. Each call starts a new shell, so cwd and exports do not carry over. Returns the last ${OUTPUT_LINES} lines or ${OUTPUT_BYTES / 1_024} KB of output and saves longer output to a file. Use start_process for servers and watchers.`,
  inputSchema: toolInput(BashInput),
  call: Effect.fnUntraced(function* ({ command, cwd, timeout }) {
    const seconds = Math.min(MAX_MINUTES * 60, Math.max(1, timeout ?? MAX_MINUTES * 60));
    const dir = machinePath(session, cwd);
    if (!session.local && session.sdk.provider !== undefined && session.sdk.provider !== "memory") {
      return yield* runInSandbox(session, command, dir, seconds);
    }
    return yield* runDirect(session, command, dir, seconds);
  }),
});
