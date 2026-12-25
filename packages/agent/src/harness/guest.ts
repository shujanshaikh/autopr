import { posix } from "node:path";

import { Effect, Option, Schema } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { SANDBOX_HOME } from "../sandbox/repo-path";
import { sdkCall } from "../sandbox/sdk-attach";
import { shellQuote } from "../sandbox/shell";
import { ToolFailed } from "./machine-tool";

export const OUTPUT_BYTES = 50 * 1_024;
export const OUTPUT_LINES = 2_000;
const INLINE_PAYLOAD_CHARS = 32_000;
const SCRIPT_TIMEOUT_MS = 60_000;
const HEADER_MARK = "@@autopr-file-tool@@";

const PRELUDE = `const fs = require("fs");
const input = JSON.parse(Buffer.from(process.argv[1] === "-" ? fs.readFileSync(0, "utf8") : process.argv[1], "base64").toString());
const say = (header, body) => process.stdout.write("${HEADER_MARK}" + JSON.stringify(header) + "\\n" + (body || ""));
const fail = (failure) => { say({ failure }); process.exit(0); };
process.on("uncaughtException", (error) => fail(String(error.message)));
`;

const decodeFailure = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ failure: Schema.String })));

export function machinePath(session: SandboxSession, path = ".") {
  if (path === "~" || path.startsWith("~/")) return posix.join(SANDBOX_HOME, path.slice(1));
  return posix.resolve(session.workDir, path);
}

export const fitsInline = (payload: object) => Buffer.byteLength(JSON.stringify(payload)) * 4 / 3 <= INLINE_PAYLOAD_CHARS;

export const runGuestScript = Effect.fnUntraced(function* (
  session: SandboxSession,
  script: string,
  payload: object,
  onMissingRuntime?: { header: string; body: string },
) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
  const inline = encoded.length <= INLINE_PAYLOAD_CHARS;
  const result = yield* sdkCall(session.sandbox.id, (signal) => session.sdk.run(
    `env -u NODE_OPTIONS node -e ${shellQuote(PRELUDE + script)} ${inline ? encoded : "-"}`,
    {
      cwd: "/",
      timeoutMs: SCRIPT_TIMEOUT_MS,
      maxOutputBytes: 4 * OUTPUT_BYTES,
      signal,
      ...(inline ? {} : { stdin: encoded }),
    },
  ));
  const start = result.stdout.indexOf(HEADER_MARK) + HEADER_MARK.length;
  const newline = result.stdout.indexOf("\n", start);
  if (onMissingRuntime && !result.timedOut && start < HEADER_MARK.length && (result.exitCode === 126 || result.exitCode === 127)) {
    return onMissingRuntime;
  }
  if (result.exitCode !== 0 || start < HEADER_MARK.length || newline < 0) {
    const reason = (result.stderr || result.stdout).trim().slice(-2_000) || (result.timedOut ? "it timed out" : `exit code ${result.exitCode}`);
    return yield* new ToolFailed({ message: `The file operation failed: ${reason}` });
  }
  const header = result.stdout.slice(start, newline);
  const refused = decodeFailure(header);
  if (Option.isSome(refused)) return yield* new ToolFailed({ message: refused.value.failure });
  return { header, body: result.stdout.slice(newline + 1) };
});
