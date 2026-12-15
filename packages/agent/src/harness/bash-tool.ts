import { randomUUID } from "node:crypto";

import { Effect, Schema } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { sdkCall } from "../sandbox/sdk-attach";
import { toolInput } from "../tool";
import { machinePath, OUTPUT_BYTES, OUTPUT_LINES } from "./guest";
import { ToolFailed, type MachineTool } from "./machine-tool";

const MAX_MINUTES = 10;
const KEPT_OUTPUT_BYTES = 4 * 1_048_576;
const OUTPUT_DIR = "/tmp/autopr-output";

const BashInput = Schema.Struct({
  command: Schema.String.annotate({ description: "The command to run" }),
  cwd: Schema.optional(Schema.String.annotate({ description: "Directory to run it in, by default the repository" })),
  timeout: Schema.optional(Schema.Finite.annotate({ description: `Seconds to wait before the command is stopped, at most and by default ${MAX_MINUTES * 60}` })),
});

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
    const tail = Buffer.from(lines.at(-1)!).subarray(-OUTPUT_BYTES).toString().replace(/^�+/, "");
    return { text: tail, notice: `Showing the last ${OUTPUT_BYTES / 1_024} KB of line ${lines.length}` };
  }
  if (start === 0) return { text: lines.join("\n") };
  return { text: lines.slice(start).join("\n"), notice: `Showing lines ${start + 1}-${lines.length} of ${lines.length}` };
}

const saveOutput = (session: SandboxSession, output: string, cut: boolean) => {
  const path = `${OUTPUT_DIR}/bash-${randomUUID()}.log`;
  return sdkCall(session.sandbox.id, () => session.sdk.files.write(path, output)).pipe(
    Effect.as(cut
      ? `. The output passed ${KEPT_OUTPUT_BYTES / 1_048_576} MB, so part of it is missing from these counts and from the saved output: ${path}. To keep all of it, run the command again with its output redirected to a file`
      : `. Full output: ${path}`),
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not save a command's full output", error), "")),
  );
};

export const bashTool = (session: SandboxSession): MachineTool<typeof BashInput.Type> => ({
  name: "bash",
  description: `Run a bash command in the repository and wait for it to exit. Each call starts a new shell, so cwd and exports do not carry over. Returns the last ${OUTPUT_LINES} lines or ${OUTPUT_BYTES / 1_024} KB of output and saves longer output to a file. Use start_process for servers and watchers.`,
  inputSchema: toolInput(BashInput),
  call: Effect.fnUntraced(function* ({ command, cwd, timeout }) {
    const seconds = Math.min(MAX_MINUTES * 60, Math.max(1, timeout ?? MAX_MINUTES * 60));
    const result = yield* sdkCall(session.sandbox.id, (signal) => session.sdk.run(command, {
      cwd: machinePath(session, cwd),
      timeoutMs: Math.ceil(seconds * 1_000),
      maxOutputBytes: KEPT_OUTPUT_BYTES,
      signal,
    }));
    const { text, notice } = outputTail(result.output);
    const shown = [text, notice ? `[${notice}${yield* saveOutput(session, result.output, result.truncated)}]` : undefined];
    if (result.ok) return shown.filter(Boolean).join("\n\n");
    const ending = result.timedOut
      ? `The command timed out after ${seconds} seconds and was stopped. Use start_process for servers and watchers.`
      : `The command exited with code ${result.exitCode}.`;
    return yield* new ToolFailed({ message: [...shown, ending].filter(Boolean).join("\n\n") });
  }),
});
