/**
 * The Promise API web calls today. Each function is a thin adapter over the
 * Effect API; web's PR switches to `AgentLayer` and deletes this module.
 */
import type { ToolSet } from "ai";
import { Effect, ManagedRuntime } from "effect";

import { makeAgentRun, type AgentRunPrompt } from "./agent-run";
import { AgentLayer } from "./layer";
import { legacySandboxFailure } from "./sandbox/errors";
import type { SandboxSessionOptions } from "./sandbox/handle";
import { legacyMemoMap } from "./sandbox/legacy";
import { makeSandboxTools, type SandboxToolsSettings as EffectToolsSettings } from "./tools";
import type { CuaComputerToolOptions } from "./tools/computer";
import { subAgentRunner, type RunSubAgent } from "./tools/sub-agent";

const runtime = ManagedRuntime.make(AgentLayer, { memoMap: legacyMemoMap });

/** @deprecated Settings for `createSandboxTools`; `makeSandboxTools` takes an Effect sub-agent runner. */
export interface SandboxToolsSettings extends Omit<EffectToolsSettings, "subAgent" | "computer"> {
  computer?: false | CuaComputerToolOptions;
  subAgent?: false | { run: RunSubAgent };
}

/** @deprecated Use `makeSandboxTools` on a runtime built from `AgentLayer`. */
export function createSandboxTools(sandboxOptions: SandboxSessionOptions, settings: SandboxToolsSettings = {}): Promise<ToolSet> {
  return runtime.runPromise(makeSandboxTools(sandboxOptions, {
    ...settings,
    subAgent: settings.subAgent ? { run: subAgentRunner(settings.subAgent.run) } : settings.subAgent,
  }).pipe(Effect.mapError(legacySandboxFailure)));
}

/** @deprecated Use `makeAgentRun` on a runtime built from `AgentLayer`. */
export function prepareAgentRun(sandboxOptions: SandboxSessionOptions, tools: ToolSet, prompt: AgentRunPrompt) {
  return runtime.runPromise(makeAgentRun(sandboxOptions, Object.keys(tools), prompt).pipe(
    Effect.mapError(legacySandboxFailure),
  ));
}
