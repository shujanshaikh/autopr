import type { ToolSet } from "ai";
import { sandboxTools, type SandboxToolsOptions } from "@opencoredev/sandbox-sdk/ai";
import { isNativeSandboxProvider } from "@autopr/config/sandbox-providers";

import { getSandboxContext, type SandboxSessionOptions } from "../sandbox";
import { createCuaComputerTool, type CuaComputerToolOptions } from "./computer";
import { createSubAgentTool, type SubAgentToolOptions } from "./sub-agent";

export interface SandboxToolsSettings {
  /** The desktop tool. Only Daytona and E2B sandboxes have a desktop. */
  computer?: false | CuaComputerToolOptions;
  subAgent?: false | SubAgentToolOptions;
}

const OUTPUT_BYTES = 50 * 1_024;

/**
 * Sandbox SDK's limits default to 30 s commands and 16 KiB of output. Builds and
 * test suites need longer, and long-running servers belong in start_process.
 */
export const SANDBOX_TOOL_LIMITS: SandboxToolsOptions["limits"] = {
  run: { timeoutMs: 10 * 60_000, maxOutputBytes: OUTPUT_BYTES },
  read_file: { maxOutputBytes: OUTPUT_BYTES },
  process_logs: { maxOutputBytes: OUTPUT_BYTES },
};

/**
 * Builds the agent's tools for one sandbox. Every provider gets Sandbox SDK's
 * tools (run, read_file, write_file, edit_file, start_process, process_logs,
 * stop_process) rooted at the working directory; Daytona and E2B add the desktop.
 * Resolving the tools starts the sandbox when it is stopped.
 */
export async function createSandboxTools(
  sandboxOptions: SandboxSessionOptions,
  settings: SandboxToolsSettings = {},
): Promise<ToolSet> {
  const context = await getSandboxContext(sandboxOptions);
  const tools: ToolSet = sandboxTools(context.sandbox, {
    root: context.workDir,
    limits: SANDBOX_TOOL_LIMITS,
  });

  if (settings.subAgent) tools["sub-agent"] = createSubAgentTool(settings.subAgent);
  if (settings.computer && isNativeSandboxProvider(context.provider)) {
    tools.computer = createCuaComputerTool(
      { ...sandboxOptions, provider: context.provider, workDir: context.workDir },
      settings.computer,
    );
  }
  return tools;
}

export type SandboxTools = ToolSet;
export type { CuaComputerToolOptions } from "./computer";
export type {
  RunSubAgent,
  SubAgentInput,
  SubAgentRunResult,
  SubAgentTask,
  SubAgentToolOptions,
} from "./sub-agent";
