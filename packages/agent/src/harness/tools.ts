import type { PatchOperation } from "@autopr/shared/patch";
import { createSandboxTools, type SandboxToolsOptions, type ToolParameters, type ToolResult } from "@opencoredev/sandbox-sdk/tools";
import { tool, type ToolSet } from "ai";
import { Effect } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import type { HarnessModel } from "./loop";
import { applyPatchOperation, PATCH_TOOL, sandboxPath } from "./patch";
import { RUN_TIMEOUT_MINUTES } from "./system-prompt";

const OUTPUT_BYTES = 50 * 1_024;

const LIMITS: SandboxToolsOptions["limits"] = {
  run: { timeoutMs: RUN_TIMEOUT_MINUTES * 60_000, maxOutputBytes: OUTPUT_BYTES },
  read_file: { maxOutputBytes: OUTPUT_BYTES },
  process_logs: { maxOutputBytes: OUTPUT_BYTES },
};

const READ_ONLY_TOOLS = ["run", "read_file", "start_process", "process_logs", "stop_process"] as const;

export function machineTools(
  session: SandboxSession,
  access: "read" | "write" = "write",
  model?: Pick<HarnessModel, "patchTool">,
): ToolSet {
  const { device } = session.sandbox;
  const patches = access === "write" ? model?.patchTool : undefined;
  const tools: ToolSet = Object.fromEntries(createSandboxTools(session.sdk, {
    root: session.workDir,
    limits: LIMITS,
    ...(access === "read" || patches ? { allow: READ_ONLY_TOOLS } : {}),
  }).map((definition) => [definition.name, tool<ToolParameters, ToolResult, Record<string, never>>({
    description: definition.description,
    inputSchema: definition.inputSchema,
    execute: async (input, { abortSignal }) => {
      const target = "path" in input ? input.path : "cwd" in input ? input.cwd : undefined;
      if (device && typeof target === "string") {
        await Effect.runPromise(device.prime(sandboxPath(session.workDir, target)), { signal: abortSignal });
      }
      return definition.execute(input, undefined, abortSignal);
    },
    toModelOutput: ({ output }) => ({ type: "text", value: output.text }),
  })]));
  if (!patches) return tools;
  let earlier: Promise<unknown> = Promise.resolve();
  const inOrder = (operation: PatchOperation) => {
    const applied = earlier.then(() => applyPatchOperation(session, operation));
    earlier = applied.catch(() => undefined);
    return applied;
  };
  return { ...tools, [PATCH_TOOL]: patches(inOrder) };
}
