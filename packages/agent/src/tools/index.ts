import type { ToolSet } from "ai";
import { isNativeSandboxProvider } from "@autopr/config/sandbox-providers";

import type { SandboxSessionOptions } from "../sandbox";
import {
  createDaytonaTools,
  type DaytonaToolsOptions,
} from "./providers/daytona";
import {
  createE2BTools,
  type E2BToolsOptions,
} from "./providers/e2b";
import { createSdkTools } from "./providers/sdk";

export function createSandboxTools(
  sandboxOptions: SandboxSessionOptions,
  options: DaytonaToolsOptions | E2BToolsOptions = {},
): SandboxTools {
  if (sandboxOptions.provider === "e2b") return createE2BTools(sandboxOptions, options);
  if (isNativeSandboxProvider(sandboxOptions.provider)) return createDaytonaTools(sandboxOptions, options);
  return createSdkTools(sandboxOptions, options);
}

export type SandboxTools = ToolSet;
export type DaytonaTools = SandboxTools;
export { createDaytonaTools, createE2BTools };
export type { DaytonaToolsOptions, E2BToolsOptions };
export type { CuaComputerToolOptions } from "./computer";
export type {
  RunSubAgent,
  SubAgentInput,
  SubAgentRunResult,
  SubAgentTask,
  SubAgentToolOptions,
} from "./sub-agent";
