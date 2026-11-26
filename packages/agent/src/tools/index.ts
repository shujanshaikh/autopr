import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Tool, ToolSet } from "ai";
import { sandboxTools, type SandboxToolsOptions } from "@opencoredev/sandbox-sdk/ai";
import type { ToolParameters, ToolResult } from "@opencoredev/sandbox-sdk/tools";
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

type SdkTool = Tool<ToolParameters, ToolResult, Record<string, never>>;

/** Runs `execute` with a different input. */
function withInput(tool: SdkTool, map: (input: ToolParameters) => ToolParameters): SdkTool {
  const execute = tool.execute!;
  return { ...tool, execute: (input, options) => execute(map(input), options) };
}

// Foreground output replays that process_logs reads by name; they belong to one tool set.
const REPLAY_NAME = /^(?:run|read)_[0-9a-f]{32}$/;
const MAX_PROCESS_NAME = 128;

const shortHash = (value: string, length: number) =>
  createHash("sha256").update(value).digest("hex").slice(0, length);

/**
 * Process names are global to a sandbox, and threads share their project's
 * sandbox. Prefixing names with the working directory keeps one thread's `dev`
 * from colliding with, or being stopped by, another worktree's.
 */
function scopeProcessNames(tools: Record<string, SdkTool>, workDir: string) {
  const prefix = `w${shortHash(workDir, 8)}-`;
  const scope = (name: string) => {
    if (name.startsWith(prefix)) return name;
    const scoped = `${prefix}${name}`;
    // Keep every name the schema accepts valid: hash the ones the prefix would overflow.
    return scoped.length <= MAX_PROCESS_NAME ? scoped : `${prefix}h${shortHash(name, 32)}`;
  };
  for (const name of ["start_process", "process_logs", "stop_process"]) {
    const tool = tools[name];
    if (!tool) continue;
    tools[name] = withInput(tool, (input) => {
      if (!("name" in input)) return input;
      if (name === "process_logs" && REPLAY_NAME.test(input.name)) return input;
      return { ...input, name: scope(input.name) };
    });
  }
}

const fileTurns = new Map<string, Promise<void>>();

/**
 * The SDK edits by reading and rewriting the whole file, so parallel edits to
 * one file would drop all but the last. Writes and edits to a file take turns,
 * across every tool set in this process.
 */
function serializeFileWrites(tools: Record<string, SdkTool>, sandboxId: string, workDir: string) {
  for (const name of ["write_file", "edit_file"]) {
    const tool = tools[name];
    const execute = tool?.execute;
    if (!tool || !execute) continue;
    tools[name] = {
      ...tool,
      async *execute(input, options) {
        // The SDK resolves the root, and then the path, against /workspace.
        const path = "path" in input && input.path ? input.path : ".";
        const key = `${sandboxId}:${posix.resolve("/workspace", workDir, path)}`;
        const previous = fileTurns.get(key) ?? Promise.resolve();
        let release = () => {};
        const turn = previous.then(() => new Promise<void>((resolve) => { release = resolve; }));
        fileTurns.set(key, turn);
        try {
          await previous;
          yield* execute(input, options) as AsyncIterable<ToolResult>;
        } finally {
          release();
          if (fileTurns.get(key) === turn) fileTurns.delete(key);
        }
      },
    };
  }
}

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
  const sdkTools = sandboxTools(context.sandbox, {
    root: context.workDir,
    limits: SANDBOX_TOOL_LIMITS,
  });
  scopeProcessNames(sdkTools, context.workDir);
  serializeFileWrites(sdkTools, context.sandbox.id, context.workDir);
  const tools: ToolSet = { ...sdkTools };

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
