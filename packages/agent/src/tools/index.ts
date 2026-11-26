import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Tool, ToolSet } from "ai";
import { sandboxTools, type SandboxToolsOptions } from "@opencoredev/sandbox-sdk/ai";
import type { ToolParameters, ToolResult } from "@opencoredev/sandbox-sdk/tools";
import { isNativeSandboxProvider } from "@autopr/config/sandbox-providers";

import type { AgentToolName } from "@autopr/shared/agent-contract";
import { getSandboxContext, type SandboxSessionOptions } from "../sandbox";
import { createCuaComputerTool, type CuaComputerToolOptions } from "./computer";
import { createSubAgentTool, type SubAgentToolOptions } from "./sub-agent";

export interface SandboxToolsSettings {
  /** The desktop tool. Only Daytona and E2B sandboxes have a desktop. */
  computer?: false | CuaComputerToolOptions;
  subAgent?: false | SubAgentToolOptions;
  /** Keeps only these tools. Throws when one of them was not built. */
  only?: readonly AgentToolName[];
}

const OUTPUT_BYTES = 50 * 1_024;

/**
 * Sandbox SDK's limits default to 30 s commands and 16 KiB of output. Builds and
 * test suites need longer, and long-running servers belong in start_process.
 */
const SANDBOX_TOOL_LIMITS: SandboxToolsOptions["limits"] = {
  run: { timeoutMs: 10 * 60_000, maxOutputBytes: OUTPUT_BYTES },
  read_file: { maxOutputBytes: OUTPUT_BYTES },
  process_logs: { maxOutputBytes: OUTPUT_BYTES },
};

type SdkTool = Tool<ToolParameters, ToolResult, Record<string, never>>;

// Foreground output replays that process_logs reads by name; they belong to one tool set.
const REPLAY_NAME = /^(?:run|read)_[0-9a-f]{32}$/;
const MAX_PROCESS_NAME = 128;

const shortHash = (value: string, length: number) =>
  createHash("sha256").update(value).digest("hex").slice(0, length);

/**
 * Process names are global to a sandbox, and threads share their project's
 * sandbox, sometimes in one checkout. Prefixing names with the working
 * directory and the thread's sandbox cache key keeps one thread's `dev` from
 * colliding with, or being stopped by, another thread's.
 */
function scopeProcessNames(tools: Record<string, SdkTool>, owner: string) {
  const scope = `w${shortHash(owner, 8)}`;
  // Names the prefix would push past the schema's limit are hashed. The two forms
  // use different separators, so a hashed name never equals a literal one.
  const literal = `${scope}-`;
  const hashed = `${scope}_`;
  const scoped = (name: string) => {
    if (name.startsWith(literal) || name.startsWith(hashed)) return name;
    return literal.length + name.length <= MAX_PROCESS_NAME ? `${literal}${name}` : `${hashed}${shortHash(name, 32)}`;
  };
  const withScopedName = (input: ToolParameters) => "name" in input ? { ...input, name: scoped(input.name) } : input;

  for (const name of ["start_process", "stop_process"] satisfies AgentToolName[]) {
    const tool = tools[name];
    const execute = tool?.execute;
    if (tool && execute) tools[name] = { ...tool, execute: (input, options) => execute(withScopedName(input), options) };
  }

  const logs = tools.process_logs;
  const readLogs = logs?.execute;
  if (!logs || !readLogs) return;
  tools.process_logs = {
    ...logs,
    async *execute(input, options) {
      const read = (next: ToolParameters) => readLogs(next, options) as AsyncIterable<ToolResult>;
      if (!("name" in input) || !REPLAY_NAME.test(input.name)) {
        yield* read(withScopedName(input));
        return;
      }
      // A replay-shaped name is usually this tool set's output replay, but it can
      // also be a background process the agent named that way. Try the process first.
      let last: ToolResult | undefined;
      for await (const output of read(withScopedName(input))) last = output;
      if (last && !/^FAILED[\s\S]*\ncode=(?:not_found|file_not_found)\b/.test(last.text)) {
        yield last;
        return;
      }
      yield* read(input);
    },
  };
}

const fileTurns = new Map<string, Promise<void>>();

/**
 * The SDK edits by reading and rewriting the whole file, so parallel edits to
 * one file would drop all but the last. Writes and edits to a file take turns,
 * across every tool set in this process.
 */
function serializeFileWrites(tools: Record<string, SdkTool>, sandboxId: string, workDir: string) {
  for (const name of ["write_file", "edit_file"] satisfies AgentToolName[]) {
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
  scopeProcessNames(sdkTools, `${context.workDir}\n${sandboxOptions.cacheKey ?? ""}`);
  serializeFileWrites(sdkTools, context.sandbox.id, context.workDir);
  const tools: ToolSet = { ...sdkTools };

  if (settings.subAgent) tools["sub-agent"] = createSubAgentTool(settings.subAgent);
  if (settings.computer && isNativeSandboxProvider(context.provider)) {
    tools.computer = createCuaComputerTool(
      { ...sandboxOptions, provider: context.provider, sandboxId: context.sandbox.id, workDir: context.workDir },
      settings.computer,
    );
  }
  return settings.only ? pickTools(tools, settings.only) : tools;
}

function pickTools(tools: ToolSet, names: readonly AgentToolName[]): ToolSet {
  return Object.fromEntries(names.map((name) => {
    const tool = tools[name];
    if (!tool) throw new Error(`The ${name} tool is not available in this sandbox.`);
    return [name, tool];
  }));
}

export { AGENT_TOOL_NAMES, type AgentToolName } from "@autopr/shared/agent-contract";
export type { CuaComputerToolOptions } from "./computer";
export type {
  RunSubAgent,
  SubAgentInput,
  SubAgentRunResult,
  SubAgentTask,
  SubAgentToolOptions,
} from "./sub-agent";
