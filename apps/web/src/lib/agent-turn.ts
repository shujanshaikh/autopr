import {
  buildSandboxAgentSystemPrompt,
  computerUsePolicy,
  createAgentStepController,
  makeAgentRun,
  makeSandboxTools,
  SETUP_CONTEXT_MESSAGES,
  SubAgentError,
  withLatestPullRequestContext,
  withSandboxAgentSetupContext,
  type SandboxSessionOptions,
  type SandboxSubAgentOptions,
} from "@autopr/agent";
import { getAgentContextLimit } from "@autopr/backend/convex/lib/agentModels";
import { sandboxProviderLabel, type SandboxProvider } from "@autopr/config/sandbox-providers";
import {
  isStepCount,
  smoothStream,
  streamText,
  wrapLanguageModel,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai";
import { Clock, Effect, Option, Ref } from "effect";

import {
  agentProviderOptions,
  agentSystemPrompt,
  createAgentResponsesModel,
} from "#/lib/agent-auth-runtime-server";
import {
  makeAgentContextCompactor,
  makeContextOverflowRecoveryMiddleware,
} from "#/lib/agent-context-compaction";
import {
  createAssistantUsageMetadata,
  usageLogAttributes,
  type AssistantUsageSource,
  type AssistantUsageStep,
} from "#/lib/agent-usage";
import { formatPullRequestCiContext } from "#/lib/pull-request-ci";
import type { AgentModelOptions, ThreadRunContext } from "#/lib/trigger-agent-contract";

const MAX_AGENT_STEPS = 100;
const MAX_SUB_AGENT_STEPS = 50;

export type AgentTurnContext = ThreadRunContext & { model: AgentModelOptions };

type RunSubAgent = SandboxSubAgentOptions["run"];

export interface AgentTurnTools {
  readonly tools: ToolSet;
  readonly bindSubAgent: (run: RunSubAgent) => Effect.Effect<void>;
}

function sandboxOptions(context: AgentTurnContext): SandboxSessionOptions {
  return {
    provider: context.sandboxProvider,
    cacheKey: context.sandboxCacheKey,
    sandboxId: context.sandboxId,
    workDir: context.sandboxWorkDir,
  };
}

function turnComputerUsePolicy(context: AgentTurnContext) {
  return computerUsePolicy({
    provider: context.sandboxProvider,
    computerUseEnabled: context.computerUseEnabled,
    demoEnabled: Boolean(context.demoEnabled),
  });
}

function modelProviderName(model: AgentModelOptions) {
  return model.provider === "xai" ? "SuperGrok subscription" : "ChatGPT / Codex subscription";
}

export const makeAgentTurnTools = Effect.fn("makeAgentTurnTools")(function* (context: AgentTurnContext) {
  const runner = yield* Ref.make(Option.none<RunSubAgent>());
  const tools = yield* makeSandboxTools(sandboxOptions(context), {
    computer: turnComputerUsePolicy(context).computer,
    subAgent: context.subAgentsEnabled === false ? false : {
      run: (task, tools) => Effect.flatMap(Ref.get(runner), Option.match({
        onNone: () => Effect.fail(new SubAgentError({
          message: "sub-agent was called before the parent agent runtime was ready.",
        })),
        onSome: (run) => run(task, tools),
      })),
    },
  });
  const turnTools: AgentTurnTools = {
    tools,
    bindSubAgent: (run) => Ref.set(runner, Option.some(run)),
  };
  return turnTools;
});

function promptCacheKey(source: string) {
  return `autopr-${source.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 120)}`;
}

const agentStreamOptions = Effect.fnUntraced(function* (options: {
  model: LanguageModel;
  selectedModel: AgentModelOptions;
  instructions: string;
  messages: ModelMessage[];
  tools: ToolSet;
  signal: AbortSignal;
}) {
  const compactor = yield* makeAgentContextCompactor({
    pinnedLeadingMessages: SETUP_CONTEXT_MESSAGES,
    contextWindow: getAgentContextLimit(options.selectedModel),
    systemPrompt: options.instructions,
    abortSignal: options.signal,
  });
  return {
    model: options.model,
    instructions: agentSystemPrompt(options.selectedModel, options.instructions),
    messages: options.messages,
    tools: options.tools,
    toolChoice: "auto" as const,
    maxRetries: 2,
    abortSignal: options.signal,
    prepareStep: createAgentStepController(compactor),
    providerOptions: agentProviderOptions(options.selectedModel, options.instructions),
  };
});

const SUB_AGENT_PROMPTS = {
  read: [
    "You are a focused, read-only sub-agent sharing the parent agent's machine and workspace.",
    "Complete only the supplied task. Do not create, edit, move, or delete files, change Git state, or install anything; use run only for commands that inspect.",
    "Do not leave background processes running. Terminate any process you start before responding.",
    "You cannot delegate further. Return a concise report of your findings with file paths, and any blocker the parent must handle.",
  ],
  write: [
    "You are a focused sub-agent making changes for the parent agent.",
    "Complete only the supplied task and stay within any stated file scope. Preserve changes you did not make.",
    "Do not commit, push, switch branches, or reset the working tree. Leave your changes uncommitted; the parent receives them when you finish.",
    "Do not leave background processes running. Terminate any process you start before responding.",
    "You cannot delegate further. Return a concise result with changed files, validation, and any blocker the parent must handle.",
  ],
};

const runSubAgent = Effect.fn("runSubAgent")(function* (
  task: Parameters<RunSubAgent>[0],
  tools: ToolSet,
  options: {
    sandboxProvider: SandboxProvider;
    setupContext: string;
    model: LanguageModel;
    selectedModel: AgentModelOptions;
    onUsageStep: (step: AssistantUsageStep) => void;
  },
) {
  const instructions = buildSandboxAgentSystemPrompt({
    sandboxProvider: options.sandboxProvider,
    modelId: options.selectedModel.modelId,
    modelProviderName: modelProviderName(options.selectedModel),
    selectedTools: Object.keys(tools),
    appendSystemPrompt: SUB_AGENT_PROMPTS[task.access].join("\n"),
  });

  const abort = new AbortController();
  const streamOptions = yield* agentStreamOptions({
    model: options.model,
    selectedModel: options.selectedModel,
    instructions,
    messages: withSandboxAgentSetupContext(
      [{ role: "user", content: `Assigned task: ${task.description}\n\n${task.prompt}` }],
      options.setupContext,
    ),
    tools,
    signal: abort.signal,
  });
  let stepCount = 0;
  return yield* Effect.tryPromise({
    try: async () => {
      const result = streamText({
        ...streamOptions,
        stopWhen: isStepCount(MAX_SUB_AGENT_STEPS),
        onStepEnd: (step) => {
          stepCount += 1;
          options.onUsageStep(step);
        },
      });
      return { output: await result.text, stepCount };
    },
    catch: (cause) => new SubAgentError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  }).pipe(Effect.onInterrupt(() => Effect.sync(() => abort.abort())));
});

export const makeAgentTurn = Effect.fn("makeAgentTurn")(function* ({
  context,
  turnTools,
  transport,
  messages,
  signal,
}: {
  context: AgentTurnContext;
  turnTools: AgentTurnTools;
  transport: "task" | "session";
  messages: ModelMessage[];
  signal: AbortSignal;
}) {
  const startedAt = yield* Clock.currentTimeMillis;
  const sandboxLabel = sandboxProviderLabel(context.sandboxProvider);
  const model = {
    ...context.model,
    promptCacheKey: context.model.promptCacheKey ?? promptCacheKey(context.threadId),
  };
  const [run, responseModel, recovery] = yield* Effect.all([
    makeAgentRun(sandboxOptions(context), Object.keys(turnTools.tools), {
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
        `Project ID: ${context.projectId}`,
        `Thread ID: ${context.threadId}`,
      ].filter(Boolean).join("\n"),
    }),
    createAgentResponsesModel(model),
    makeContextOverflowRecoveryMiddleware({ pinnedLeadingMessages: SETUP_CONTEXT_MESSAGES }),
  ], { concurrency: "unbounded" });
  const languageModel = wrapLanguageModel({ model: responseModel, middleware: recovery });

  const subAgentUsage: AssistantUsageSource[] = [];
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof runSubAgent>>>();
  yield* turnTools.bindSubAgent((task, sandboxTools) => runSubAgent(task, sandboxTools, {
    sandboxProvider: run.sandbox.provider,
    setupContext: run.setupContext,
    model: languageModel,
    selectedModel: model,
    onUsageStep: (step) => {
      subAgentUsage.push({ modelId: model.modelId, step });
    },
  }).pipe(Effect.provideContext(services)));

  const streamOptions = yield* agentStreamOptions({
    model: languageModel,
    selectedModel: model,
    instructions: run.instructions,
    messages: withSandboxAgentSetupContext(
      withLatestPullRequestContext(
        messages,
        context.pullRequestCi ? formatPullRequestCiContext(context.pullRequestCi) : undefined,
      ),
      run.setupContext,
    ),
    tools: turnTools.tools,
    signal,
  });

  return {
    options: {
      ...streamOptions,
      stopWhen: isStepCount(MAX_AGENT_STEPS),
      experimental_transform: smoothStream({ chunking: "word", delayInMs: null }),
    },
    usage: Effect.fn("AgentTurn.usage")(function* (steps: readonly AssistantUsageStep[]) {
      const completedAt = yield* Clock.currentTimeMillis;
      const metadata = createAssistantUsageMetadata(steps, model.modelId, startedAt, completedAt, subAgentUsage);
      yield* Effect.logInfo("agent run usage").pipe(Effect.annotateLogs({
        threadId: context.threadId,
        modelId: model.modelId,
        ...usageLogAttributes(metadata),
      }));
      return metadata;
    }),
  };
});

export type AgentTurn = Effect.Success<ReturnType<typeof makeAgentTurn>>;
