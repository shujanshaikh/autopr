import type { ToolSet } from "ai";

import type { SandboxSessionOptions } from "../../sandbox";
import { createBackgroundProcessScope } from "../background-process-scope";
import { createSandboxBashTool } from "../bash";
import { createSandboxEditTool } from "../edit";
import { createSandboxFindTool } from "../find";
import { createSandboxGrepTool } from "../grep";
import { createSandboxLsTool } from "../ls";
import { createSandboxProcessTool } from "../process";
import { createSandboxReadTool } from "../read";
import { createSandboxInfoTool } from "../sandbox-info";
import { createSubAgentTool, type SubAgentToolOptions } from "../sub-agent";
import { createSandboxWriteTool } from "../write";

export interface SdkToolsOptions {
  subAgent?: false | SubAgentToolOptions;
  /** compact-tool-output experiment: sparse read line numbers and short bash headers. */
  compactOutput?: boolean;
}

/** Builds tools for Sandbox SDK providers. They have no desktop, so there is no computer tool. */
export function createSdkTools(
  sandboxOptions: SandboxSessionOptions,
  options: SdkToolsOptions = {},
): ToolSet {
  const backgroundProcesses = createBackgroundProcessScope();
  const tools: ToolSet = {
    sandboxInfo: createSandboxInfoTool(sandboxOptions),
    read: createSandboxReadTool(sandboxOptions, { compactOutput: options.compactOutput }),
    ls: createSandboxLsTool(sandboxOptions),
    find: createSandboxFindTool(sandboxOptions),
    grep: createSandboxGrepTool(sandboxOptions),
    edit: createSandboxEditTool(sandboxOptions),
    write: createSandboxWriteTool(sandboxOptions),
    bash: createSandboxBashTool(sandboxOptions, backgroundProcesses, { compactOutput: options.compactOutput }),
    process: createSandboxProcessTool(sandboxOptions, backgroundProcesses),
  };

  if (options.subAgent) tools["sub-agent"] = createSubAgentTool(options.subAgent);
  return tools;
}
