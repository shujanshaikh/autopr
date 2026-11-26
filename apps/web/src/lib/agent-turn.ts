import {
  computerUsePolicy,
  createAgentStepController,
  createSandboxTools,
  prepareAgentRun,
  SETUP_CONTEXT_MESSAGES,
  withSandboxAgentSetupContext,
  type AgentToolName,
  type RunSubAgent,
  type SandboxSessionOptions,
} from "@autopr/agent";
import { sandboxProviderLabel } from "@autopr/agent/sandbox";
import { logger } from "@trigger.dev/sdk";
import {
  isStepCount,
  smoothStream,
  streamText,
  wrapLanguageModel,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai";

import {
  createAgentContextCompactor,
  createContextOverflowRecoveryMiddleware,
} from "#/lib/agent-context-compaction";
import {
  agentProviderOptions,
  agentSystemPrompt,
  createAgentResponseModels,
} from "#/lib/agent-auth-runtime-server";
import { getAgentContextLimit } from "#/lib/agent-models";
import {
  createAssistantUsageMetadata,
  usageLogAttributes,
  type AssistantUsageSource,
  type AssistantUsageStep,
} from "#/lib/agent-usage";
import type { AgentModelOptions, AgentTaskOptions } from "#/lib/trigger-agent-contract";

const MAX_AGENT_STEPS = 100;
const MAX_SUB_AGENT_STEPS = 50;
const SUB_AGENT_TOOLS = ["run", "read_file", "start_process", "process_logs", "stop_process"] satisfies AgentToolName[];

/** What a turn needs from either Trigger task's payload: the thread, its sandbox, its settings, and its model. */
export type AgentTurnContext = Pick<
  AgentTaskOptions,
  | "projectId"
  | "threadId"
  | "sandboxCacheKey"
  | "sandboxId"
  | "sandboxProvider"
  | "sandboxWorkDir"
  | "repoUrl"
  | "repoBranch"
  | "repoName"
  | "demoEnabled"
  | "computerUseEnabled"
  | "subAgentsEnabled"
> & { model: AgentModelOptions };

export interface AgentTurnTools {
  tools: ToolSet;
  /** Connects the sub-agent tool to its model once startAgentTurn has one. */
  bindSubAgent(run: RunSubAgent): void;
}

function sandboxOptions(context: AgentTurnContext): SandboxSessionOptions {
  return {
    provider: context.sandboxProvider,
    cacheKey: context.sandboxCacheKey,
    sandboxId: context.sandboxId,
    workDir: context.sandboxWorkDir,
    repoUrl: context.repoUrl,
    repoBranch: context.repoBranch,
    repoName: context.repoName,
  };
}

function turnComputerUsePolicy(context: AgentTurnContext) {
  return computerUsePolicy({
    provider: context.sandboxProvider,
    computerUseEnabled: context.computerUseEnabled,
    demoEnabled: Boolean(context.demoEnabled && context.projectId && context.threadId),
  });
}

function modelProviderName(model: AgentModelOptions) {
  return model.provider === "xai" ? "SuperGrok subscription" : "ChatGPT / Codex subscription";
}

/** Builds the tools for one turn. The chat task builds them before its run starts. */
export async function createAgentTurnTools(context: AgentTurnContext): Promise<AgentTurnTools> {
  let runSubAgent: RunSubAgent | undefined;
  const tools = await createSandboxTools(sandboxOptions(context), {
    computer: turnComputerUsePolicy(context).computer,
    subAgent: context.subAgentsEnabled === false ? false : {
      run: async (task) => {
        if (!runSubAgent) {
          throw new Error("sub-agent was called before the parent agent runtime was ready.");
        }
        return runSubAgent(task);
      },
    },
  });

  return {
    tools,
    bindSubAgent(run) {
      runSubAgent = run;
    },
  };
}

/**
 * Prepares a turn: the sandbox prompt, both models, and the sub-agent runner.
 * Returns the streamText options both Trigger tasks share, and `usage`, which
 * logs and returns the turn's usage metadata once its steps are known.
 */
export async function startAgentTurn({
  context,
  turnTools,
  transport,
  messages,
  signal,
}: {
  context: AgentTurnContext;
  turnTools: AgentTurnTools;
  /** How the turn reaches the user: a one-off task run or a durable chat Session. */
  transport: "task" | "session";
  messages: ModelMessage[];
  signal: AbortSignal;
}) {
  const startedAt = Date.now();
  const sandboxLabel = sandboxProviderLabel(context.sandboxProvider);
  const model = {
    ...context.model,
    promptCacheKey: context.model.promptCacheKey ?? promptCacheKey(context.threadId ?? context.sandboxCacheKey),
  };
  const [run, responseModels] = await Promise.all([
    prepareAgentRun(sandboxOptions(context), turnTools.tools, {
      modelId: model.modelId,
      modelProviderName: modelProviderName(model),
      appendSystemPrompt: [
        transport === "task"
          ? `This chat is streamed through a durable Trigger.dev task. The ${sandboxLabel} sandbox is created before you answer and all tools operate inside that sandbox.`
          : `This chat is streamed through a durable Trigger.dev Session. The ${sandboxLabel} sandbox is prepared before you answer and all tools operate inside that sandbox.`,
        turnComputerUsePolicy(context).instructions,
      ].join("\n"),
      runContext: [
        context.repoUrl ? `Repository: ${context.repoUrl}` : undefined,
        context.repoBranch ? `Repository branch: ${context.repoBranch}` : undefined,
        context.projectId ? `Project ID: ${context.projectId}` : undefined,
        context.threadId ? `Thread ID: ${context.threadId}` : undefined,
      ].filter(Boolean).join("\n"),
    }),
    createAgentResponseModels(model),
  ]);

  const subAgentUsage: AssistantUsageSource[] = [];
  turnTools.bindSubAgent(createSubAgentRunner({
    sandbox: run.sandbox,
    model: withContextOverflowRecovery(responseModels.subAgent),
    selectedModel: responseModels.subAgentOptions,
    parentAbortSignal: signal,
    onUsageStep: (step) => {
      subAgentUsage.push({ modelId: responseModels.subAgentOptions.modelId, step });
    },
  }));

  return {
    options: {
      ...agentStreamOptions({
        model: withContextOverflowRecovery(responseModels.parent),
        selectedModel: model,
        instructions: run.instructions,
        messages: withSandboxAgentSetupContext(messages, run.setupContext),
        tools: turnTools.tools,
        signal,
      }),
      stopWhen: isStepCount(MAX_AGENT_STEPS),
      experimental_transform: smoothStream({ chunking: "word", delayInMs: null }),
    },
    usage(steps: readonly AssistantUsageStep[]) {
      const metadata = createAssistantUsageMetadata(steps, model.modelId, startedAt, Date.now(), subAgentUsage);
      logger.info("agent run usage", {
        threadId: context.threadId,
        modelId: model.modelId,
        ...usageLogAttributes(metadata),
      });
      return metadata;
    },
  };
}

function promptCacheKey(source: string) {
  return `autopr-${source.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 120)}`;
}

function withContextOverflowRecovery(model: Parameters<typeof wrapLanguageModel>[0]["model"]) {
  return wrapLanguageModel({
    model,
    middleware: createContextOverflowRecoveryMiddleware({ pinnedLeadingMessages: SETUP_CONTEXT_MESSAGES }),
  });
}

/** streamText options the parent turn and its sub-agents share. */
function agentStreamOptions({
  model,
  selectedModel,
  instructions,
  messages,
  tools,
  signal,
}: {
  model: LanguageModel;
  selectedModel: AgentModelOptions;
  instructions: string;
  messages: ModelMessage[];
  tools: ToolSet;
  signal: AbortSignal;
}) {
  return {
    model,
    instructions: agentSystemPrompt(selectedModel, instructions),
    messages,
    tools,
    toolChoice: "auto" as const,
    maxRetries: 2,
    abortSignal: signal,
    prepareStep: createAgentStepController(createAgentContextCompactor({
      pinnedLeadingMessages: SETUP_CONTEXT_MESSAGES,
      contextWindow: getAgentContextLimit(selectedModel),
      systemPrompt: instructions,
      abortSignal: signal,
    })),
    providerOptions: agentProviderOptions(selectedModel, instructions),
  };
}

/** Runs a fresh, non-recursive agent conversation against the parent's sandbox and model. */
function createSubAgentRunner(options: {
  sandbox: SandboxSessionOptions;
  model: LanguageModel;
  selectedModel: AgentModelOptions;
  parentAbortSignal: AbortSignal;
  onUsageStep: (step: AssistantUsageStep) => void;
}): RunSubAgent {
  return async ({ description, prompt, abortSignal }) => {
    const signal = abortSignal ? AbortSignal.any([options.parentAbortSignal, abortSignal]) : options.parentAbortSignal;
    const tools = await createSandboxTools(options.sandbox, { only: SUB_AGENT_TOOLS });
    const run = await prepareAgentRun(options.sandbox, tools, {
      modelId: options.selectedModel.modelId,
      modelProviderName: modelProviderName(options.selectedModel),
      runContext: `Assigned task: ${description}`,
      appendSystemPrompt: [
        "You are a focused sub-agent working inside the parent agent's sandbox.",
        "Complete only the supplied task. Other agents may be working in the same repository, so preserve unrelated changes and stay within any stated file scope.",
        "Do not leave background processes running. Terminate any process you start before responding.",
        "You cannot delegate further. Return a concise result with changed files, validation, and any blocker the parent must handle.",
      ].join("\n"),
    });

    let stepCount = 0;
    const result = streamText({
      ...agentStreamOptions({
        model: options.model,
        selectedModel: options.selectedModel,
        instructions: run.instructions,
        messages: withSandboxAgentSetupContext([{ role: "user", content: prompt }], run.setupContext),
        tools,
        signal,
      }),
      stopWhen: isStepCount(MAX_SUB_AGENT_STEPS),
      onStepEnd: (step) => {
        stepCount += 1;
        options.onUsageStep(step);
      },
    });

    return { output: await result.text, stepCount };
  };
}
