import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Tool, ToolSet } from "ai";
import { sandboxTools, type SandboxToolsOptions } from "@opencoredev/sandbox-sdk/ai";
import type { ToolParameters, ToolResult } from "@opencoredev/sandbox-sdk/tools";
import { Context, Effect, Exit, Layer, RcMap, Schema, Scope, Semaphore } from "effect";

import type { AgentToolName } from "@autopr/shared/agent-contract";
import { isNotFoundToolText, isOutputReplayName } from "@autopr/shared/sandbox-tool-parts";
import type { SandboxSessionOptions } from "../sandbox/handle";
import { Sandboxes } from "../sandbox/sandboxes";
import { makeCuaComputerTool, type CuaComputerToolOptions } from "./computer";
import { makeSubAgentTool, type SubAgentToolOptions } from "./sub-agent";

export interface SandboxToolsSettings {
  /** The desktop tool. Only Daytona and E2B sandboxes have a desktop. */
  computer?: false | CuaComputerToolOptions;
  subAgent?: false | SubAgentToolOptions;
  /** Keeps only these tools. Fails when one of them was not built. */
  only?: readonly AgentToolName[];
}

/** `only` named a tool this sandbox does not get. */
export class ToolUnavailableError extends Schema.TaggedError<ToolUnavailableError>()("ToolUnavailableError", {
  tool: Schema.String,
}) {
  override get message() {
    return `The ${this.tool} tool is not available in this sandbox.`;
  }
}

const OUTPUT_BYTES = 50 * 1_024;
export const RUN_TIMEOUT_MINUTES = 10;

/**
 * Sandbox SDK's limits default to 30 s commands and 16 KiB of output. Builds and
 * test suites need longer, and long-running servers belong in start_process.
 */
const SANDBOX_TOOL_LIMITS: SandboxToolsOptions["limits"] = {
  run: { timeoutMs: RUN_TIMEOUT_MINUTES * 60_000, maxOutputBytes: OUTPUT_BYTES },
  read_file: { maxOutputBytes: OUTPUT_BYTES },
  process_logs: { maxOutputBytes: OUTPUT_BYTES },
};

type SdkTool = Tool<ToolParameters, ToolResult, Record<string, never>>;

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
      // Foreground output replays belong to the tool set that produced them, so they are not scoped.
      if (!("name" in input) || !isOutputReplayName(input.name)) {
        yield* read(withScopedName(input));
        return;
      }
      // A replay-shaped name is usually this tool set's output replay, but it can
      // also be a background process the agent named that way. Try the process first.
      let last: ToolResult | undefined;
      for await (const output of read(withScopedName(input))) last = output;
      if (last && !isNotFoundToolText(last.text)) {
        yield last;
        return;
      }
      yield* read(input);
    },
  };
}

/**
 * Per-file write locks shared by every tool set the runtime builds. The SDK
 * edits by reading and rewriting the whole file, so parallel edits to one
 * file would drop all but the last.
 */
export class FileWriteLocks extends Context.Service<FileWriteLocks, {
  /** Waits for `key`'s lock. Run the returned effect to release it. */
  acquire(key: string): Effect.Effect<Effect.Effect<void>>;
}>()("@autopr/agent/tools/FileWriteLocks") {
  static readonly layer = Layer.effect(FileWriteLocks, Effect.gen(function* () {
    const locks = yield* RcMap.make({ lookup: (_key: string) => Semaphore.make(1) });
    return FileWriteLocks.of({
      acquire: (key) => Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
        const scope = yield* Scope.make();
        const close = Scope.close(scope, Exit.void);
        const lock = yield* RcMap.get(locks, key).pipe(Scope.provide(scope));
        yield* restore(lock.take(1)).pipe(Effect.onInterrupt(() => close));
        return lock.release(1).pipe(Effect.andThen(close));
      })),
    });
  }));
}

/** Writes and edits to one file take turns, across every tool set in the runtime. */
function serializeFileWrites(
  tools: Record<string, SdkTool>,
  sandboxId: string,
  workDir: string,
  acquire: (key: string) => Promise<() => Promise<void>>,
) {
  for (const name of ["write_file", "edit_file"] satisfies AgentToolName[]) {
    const tool = tools[name];
    const execute = tool?.execute;
    if (!tool || !execute) continue;
    tools[name] = {
      ...tool,
      async *execute(input, options) {
        // The SDK resolves the root, and then the path, against /workspace.
        const path = "path" in input && input.path ? input.path : ".";
        const release = await acquire(`${sandboxId}:${posix.resolve("/workspace", workDir, path)}`);
        try {
          yield* execute(input, options) as AsyncIterable<ToolResult>;
        } finally {
          await release();
        }
      },
    };
  }
}

/**
 * Builds the agent's tools for one sandbox. Every provider gets Sandbox SDK's
 * tools (run, read_file, write_file, edit_file, start_process, process_logs,
 * stop_process) rooted at the working directory; Daytona and E2B add the desktop.
 * Building the tools starts the sandbox when it is stopped. Each tool's
 * `execute` runs on the services this effect was run with.
 */
export const makeSandboxTools = Effect.fn("makeSandboxTools")(function* (
  sandboxOptions: SandboxSessionOptions,
  settings: SandboxToolsSettings = {},
) {
  const session = yield* Sandboxes.use((sandboxes) => sandboxes.session(sandboxOptions));
  const locks = yield* FileWriteLocks;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  const sdkTools = sandboxTools(session.sdk, { root: session.workDir, limits: SANDBOX_TOOL_LIMITS });
  scopeProcessNames(sdkTools, `${session.workDir}\n${sandboxOptions.cacheKey ?? ""}`);
  serializeFileWrites(sdkTools, session.sandbox.id, session.workDir, async (key) => {
    const release = await run(locks.acquire(key));
    return () => run(release);
  });
  const tools: ToolSet = { ...sdkTools };

  if (settings.subAgent) tools["sub-agent"] = yield* makeSubAgentTool(settings.subAgent);
  if (settings.computer && session.sandbox.desktop) {
    tools.computer = yield* makeCuaComputerTool(
      { ...sandboxOptions, provider: session.provider, sandboxId: session.sandbox.id, workDir: session.workDir },
      settings.computer,
    );
  }
  if (!settings.only) return tools;
  const picked: ToolSet = {};
  for (const name of settings.only) {
    const tool = tools[name];
    if (!tool) return yield* new ToolUnavailableError({ tool: name });
    picked[name] = tool;
  }
  return picked;
});

export type { AgentToolName } from "@autopr/shared/agent-contract";
export { subAgentRunner, type RunSubAgent, type SubAgentToolOptions } from "./sub-agent";
export type { CuaComputerToolOptions } from "./computer";
