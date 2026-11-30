import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Tool, ToolSet } from "ai";
import { sandboxTools, type SandboxToolsOptions } from "@opencoredev/sandbox-sdk/ai";
import type { ToolParameters, ToolResult } from "@opencoredev/sandbox-sdk/tools";
import { Context, Effect, Exit, Layer, RcMap, Scope, Semaphore } from "effect";

import type { AgentToolName } from "@autopr/shared/agent-contract";
import { isNotFoundToolText, isOutputReplayName } from "@autopr/shared/sandbox-tool-parts";
import type { SandboxSession, SandboxSessionOptions } from "../sandbox/handle";
import { Sandboxes } from "../sandbox/sandboxes";
import { makeComputerTool, type ComputerToolOptions } from "./computer";
import { type CrewPort, makeCrewTools } from "./crew";
import {
  makeSubAgentTool,
  READ_SUB_AGENT_TOOLS,
  runOnForkedMachine,
  type SubAgentError,
  type SubAgentInput,
  type SubAgentRunResult,
} from "./sub-agent";

export interface SandboxSubAgentOptions {
  run: (task: SubAgentInput, tools: ToolSet) => Effect.Effect<SubAgentRunResult, SubAgentError>;
}

export interface SandboxToolsSettings {
  computer?: false | ComputerToolOptions;
  subAgent?: false | SandboxSubAgentOptions;
  crew?: CrewPort;
}

const OUTPUT_BYTES = 50 * 1_024;
export const RUN_TIMEOUT_MINUTES = 10;

const SANDBOX_TOOL_LIMITS: SandboxToolsOptions["limits"] = {
  run: { timeoutMs: RUN_TIMEOUT_MINUTES * 60_000, maxOutputBytes: OUTPUT_BYTES },
  read_file: { maxOutputBytes: OUTPUT_BYTES },
  process_logs: { maxOutputBytes: OUTPUT_BYTES },
};

type SdkTool = Tool<ToolParameters, ToolResult, Record<string, never>>;

const MAX_PROCESS_NAME = 128;

const shortHash = (value: string, length: number) =>
  createHash("sha256").update(value).digest("hex").slice(0, length);

function scopeProcessNames(tools: Record<string, SdkTool>, owner: string) {
  const scope = `w${shortHash(owner, 8)}`;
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
      if (!("name" in input) || !isOutputReplayName(input.name)) {
        yield* read(withScopedName(input));
        return;
      }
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

export class FileWriteLocks extends Context.Service<FileWriteLocks, {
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

export const makeSandboxTools = Effect.fn("makeSandboxTools")(function* (
  sandboxOptions: SandboxSessionOptions,
  settings: SandboxToolsSettings = {},
) {
  const sandboxes = yield* Sandboxes;
  const session = yield* sandboxes.session(sandboxOptions);
  const locks = yield* FileWriteLocks;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  const coreTools = (target: SandboxSession): ToolSet => {
    const sdkTools = sandboxTools(target.sdk, { root: target.workDir, limits: SANDBOX_TOOL_LIMITS });
    scopeProcessNames(sdkTools, `${target.workDir}\n${sandboxOptions.cacheKey ?? ""}`);
    serializeFileWrites(sdkTools, target.sandbox.id, target.workDir, async (key) => {
      const release = await run(locks.acquire(key));
      return () => run(release);
    });
    return sdkTools;
  };
  const tools = coreTools(session);

  if (settings.subAgent) {
    const subAgent = settings.subAgent;
    const applyPatches = yield* Semaphore.make(1);
    const readTools = (): ToolSet => {
      const all = coreTools(session);
      return Object.fromEntries(READ_SUB_AGENT_TOOLS.flatMap((name) => all[name] ? [[name, all[name]]] : []));
    };
    tools["sub-agent"] = yield* makeSubAgentTool({
      run: (task) => task.access === "write"
        ? runOnForkedMachine(session, applyPatches, (target) => subAgent.run(task, coreTools(target))).pipe(
            Effect.provideService(Sandboxes, sandboxes),
          )
        : subAgent.run(task, readTools()),
    });
  }
  if (settings.computer) {
    tools.computer = yield* makeComputerTool(
      { ...sandboxOptions, sandboxId: session.sandbox.id, workDir: session.workDir },
      settings.computer,
    );
  }
  return settings.crew ? { ...tools, ...yield* makeCrewTools(settings.crew) } : tools;
});

export type { AgentToolName } from "@autopr/shared/agent-contract";
export type { ComputerToolOptions } from "./computer";
