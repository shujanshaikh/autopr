import type { PatchOperation } from "@autopr/shared/patch";
import { createSandboxTools, type SandboxToolsOptions, type ToolParameters, type ToolResult } from "@opencoredev/sandbox-sdk/tools";
import { tool, type ToolSet } from "ai";

import type { SandboxSession } from "../sandbox/handle";
import type { HarnessModel } from "./loop";
import { applyPatchOperation, PATCH_TOOL } from "./patch";
import { OUTPUT_BYTES, sandboxTools } from "./sandbox-tools";

const PROCESS_TOOLS = ["start_process", "process_logs", "stop_process"] as const;

const LIMITS: SandboxToolsOptions["limits"] = {
  process_logs: { maxOutputBytes: OUTPUT_BYTES },
};

export function machineTools(
  session: SandboxSession,
  access: "read" | "write" = "write",
  model?: Pick<HarnessModel, "patchTool">,
): ToolSet {
  const patches = access === "write" ? model?.patchTool : undefined;
  const processes: ToolSet = Object.fromEntries(createSandboxTools(session.sdk, {
    root: session.workDir,
    limits: LIMITS,
    allow: PROCESS_TOOLS,
  }).map((definition) => [definition.name, tool<ToolParameters, ToolResult, Record<string, never>>({
    description: definition.description,
    inputSchema: definition.inputSchema,
    execute: (input, { abortSignal }) => definition.execute(input, undefined, abortSignal),
    toModelOutput: ({ output }) => ({ type: "text", value: output.text }),
  })]));
  const tools: ToolSet = { ...sandboxTools(session, access === "read" || patches ? "read" : "write"), ...processes };
  if (!patches) return tools;
  let earlier: Promise<unknown> = Promise.resolve();
  const inOrder = (operation: PatchOperation) => {
    const applied = earlier.then(() => applyPatchOperation(session, operation));
    earlier = applied.catch(() => undefined);
    return applied;
  };
  return { ...tools, [PATCH_TOOL]: patches(inOrder) };
}
