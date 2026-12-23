import { PATCH_TOOL } from "@autopr/shared/patch";
import { createSandboxTools, type ToolParameters } from "@opencoredev/sandbox-sdk/tools";
import type { ToolSet } from "ai";
import { Effect } from "effect";

import { localProcessTools } from "../local/processes";
import type { SandboxSession } from "../sandbox/handle";
import { sdkCall } from "../sandbox/sdk-attach";
import type { RunToolEffect } from "../tool";
import { bashTool } from "./bash-tool";
import { editTool } from "./edit-tool";
import { makeFileLocks } from "./file-locks";
import { machinePath, OUTPUT_BYTES } from "./guest";
import { machineTool, ToolFailed, type MachineTool } from "./machine-tool";
import type { HarnessModel } from "./model";
import { applyPatchOperation } from "./patch";
import { readTool } from "./read-tool";
import { writeTool } from "./write-tool";

const PROCESS_TOOLS = {
  start_process: "Start a named background process, such as a dev server or a watcher. With port, wait until it accepts connections.",
  process_logs: "Read the output of a background process. Pass the returned cursor to read on from there.",
  stop_process: "Stop a background process you started.",
} as const;

const STATUS_LINES = /^(OK|FAILED)\b.*\noutput:\n/;

function processTools(session: SandboxSession): MachineTool<ToolParameters>[] {
  return createSandboxTools(session.sdk, {
    root: session.workDir,
    limits: { process_logs: { maxOutputBytes: OUTPUT_BYTES } },
    allow: Object.keys(PROCESS_TOOLS) as (keyof typeof PROCESS_TOOLS)[],
  }).map((definition) => ({
    name: definition.name,
    description: PROCESS_TOOLS[definition.name as keyof typeof PROCESS_TOOLS],
    inputSchema: definition.inputSchema,
    call: Effect.fnUntraced(function* (input) {
      const { text } = yield* sdkCall(session.sandbox.id, (signal) => definition.execute(input, undefined, signal));
      const status = STATUS_LINES.exec(text);
      const body = text.slice(status?.[0].length ?? 0).trimEnd();
      return status?.[1] === "FAILED" ? yield* new ToolFailed({ message: body }) : body;
    }),
  }));
}

export const machineTools = Effect.fnUntraced(function* (
  session: SandboxSession,
  access: "read" | "write" = "write",
  model?: Pick<HarnessModel, "patchTool">,
) {
  const services = yield* Effect.context<never>();
  const run: RunToolEffect<never> = (effect, signal) => Effect.runPromiseWith(services)(effect, signal ? { signal } : undefined);
  const locked = makeFileLocks();
  const patchTool = access === "write" ? model?.patchTool : undefined;
  const tools: ToolSet = { ...machineTool(run, readTool(session)), ...machineTool(run, bashTool(session)) };
  if (patchTool) {
    tools[PATCH_TOOL] = patchTool((operation) =>
      run(locked(machinePath(session, operation.path), applyPatchOperation(session, operation)), undefined));
  } else if (access === "write") {
    Object.assign(tools, machineTool(run, editTool(session, locked)), machineTool(run, writeTool(session, locked)));
  }
  if (session.local) {
    const { start, logs, stop } = localProcessTools(session.local.processes, (path) => machinePath(session, path));
    return Object.assign(tools, machineTool(run, start), machineTool(run, logs), machineTool(run, stop)) as ToolSet;
  }
  return Object.assign(tools, ...processTools(session).map((definition) => machineTool(run, definition))) as ToolSet;
});
