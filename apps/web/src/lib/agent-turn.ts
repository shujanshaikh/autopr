import {
  buildSandboxAgentSystemPrompt,
  pilotInstructions,
  computerUsePolicy,
  mentionsComputerUse,
  type CrewPort,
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
import { MAX_CREW_THREADS } from "@autopr/backend/convex/lib/pilot";
import { threadArtifactsDir } from "@autopr/shared/workspace-artifacts";
import {
  isStepCount,
  smoothStream,
  streamText,
  wrapLanguageModel,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai";
import { Clock, Duration, Effect, Option, Ref } from "effect";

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
  createAgentRunMetrics,
  createAssistantUsageMetadata,
  usageLogAttributes,
  type AssistantUsageSource,
  type AssistantUsageStep,
} from "#/lib/agent-usage";
import type { AgentTurnDrive } from "#/lib/agent-drive";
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
    cacheKey: context.sandboxCacheKey,
    sandboxId: context.sandboxId,
    workDir: context.sandboxWorkDir,
  };
}

function turnComputerUsePolicy(context: AgentTurnContext, messages: readonly ModelMessage[]) {
  return computerUsePolicy({
    mentioned: mentionsComputerUse(messages),
    demoEnabled: Boolean(context.demoEnabled),
  });
}

function withoutComputer(tools: ToolSet): ToolSet {
  return Object.fromEntries(Object.entries(tools).filter(([name]) => name !== "computer"));
}

function modelProviderName(model: AgentModelOptions) {
  return model.provider === "xai" ? "SuperGrok subscription" : "ChatGPT / Codex subscription";
}

export const makeAgentTurnTools = Effect.fn("makeAgentTurnTools")(function* (context: AgentTurnContext, crew?: CrewPort) {
  const runner = yield* Ref.make(Option.none<RunSubAgent>());
  const tools = yield* makeSandboxTools(sandboxOptions(context), {
    computer: { recordingEnabled: Boolean(context.demoEnabled) },
    subAgent: context.subAgentsEnabled === false ? false : {
      run: (task, tools) => Effect.flatMap(Ref.get(runner), Option.match({
        onNone: () => Effect.fail(new SubAgentError({
          message: "sub-agent was called before the parent agent runtime was ready.",
        })),
        onSome: (run) => run(task, tools),
      })),
    },
    crew,
  });
  const turnTools: AgentTurnTools = {
    tools,
    bindSubAgent: (run) => Ref.set(runner, Option.some(run)),
  };
  return turnTools;
});

function latestUserText(messages: ModelMessage[]) {
  const message = messages.findLast((candidate) => candidate.role === "user");
  if (!message) return "";
  return typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join(" ");
}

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
    "Do not edit Drive files under .autopr/drive; changes there are not saved from sub-agents. Report any Drive change the task needs so the parent can make it.",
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
    setupContext: string;
    model: LanguageModel;
    selectedModel: AgentModelOptions;
    onUsageStep: (step: AssistantUsageStep) => void;
  },
) {
  const instructions = buildSandboxAgentSystemPrompt({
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
  onSandboxReady,
  drive,
}: {
  context: AgentTurnContext;
  turnTools: AgentTurnTools;
  transport: "task" | "session";
  messages: ModelMessage[];
  signal: AbortSignal;
  onSandboxReady: Effect.Effect<void>;
  drive?: AgentTurnDrive;
}) {
  const startedAt = yield* Clock.currentTimeMillis;
  const model = {
    ...context.model,
    promptCacheKey: context.model.promptCacheKey ?? promptCacheKey(context.threadId),
  };
  const computerUse = turnComputerUsePolicy(context, messages);
  const tools = computerUse.computer ? turnTools.tools : withoutComputer(turnTools.tools);
  const [run, responseModel, recovery] = yield* Effect.all([
    makeAgentRun(sandboxOptions(context), Object.keys(tools), {
      modelId: model.modelId,
      modelProviderName: modelProviderName(model),
      appendSystemPrompt: [
        transport === "task"
          ? `This chat is streamed through a durable Trigger.dev task. The Boat sandbox is created before you answer and all tools operate inside that sandbox.`
          : `This chat is streamed through a durable Trigger.dev Session. The Boat sandbox is prepared before you answer and all tools operate inside that sandbox.`,
        computerUse.instructions,
        context.pilot
          ? pilotInstructions({
              role: context.pilot.role,
              name: context.pilot.name,
              threadId: context.threadId,
              maxCrewThreads: MAX_CREW_THREADS,
            })
          : undefined,
      ].filter(Boolean).join("\n"),
      runContext: [
        context.repoUrl ? `Repository: ${context.repoUrl}` : undefined,
        context.repoBranch ? `Repository branch: ${context.repoBranch}` : undefined,
        context.repoBaseBranch ? `Base branch for pull requests: ${context.repoBaseBranch}` : undefined,
        context.machineContext,
        `Project ID: ${context.projectId}`,
        `Thread ID: ${context.threadId}`,
        `Screenshots directory: ${threadArtifactsDir(context.threadId)}`,
        context.pilot?.roster,
      ].filter(Boolean).join("\n"),
      turn: { threadId: context.threadId, label: latestUserText(messages) },
    }, onSandboxReady, drive?.load),
    createAgentResponsesModel(model),
    makeContextOverflowRecoveryMiddleware({ pinnedLeadingMessages: SETUP_CONTEXT_MESSAGES }),
  ], { concurrency: "unbounded" });
  if (drive) yield* Effect.forkScoped(drive.recordSkills(run.skills));
  const languageModel = wrapLanguageModel({ model: responseModel, middleware: recovery });

  const additionalUsage: AssistantUsageSource[] = [];
  const timing = { buildStartedAt: yield* Clock.currentTimeMillis, subAgentMs: 0 };
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof runSubAgent>>>();
  yield* turnTools.bindSubAgent((task, sandboxTools) => runSubAgent(task, sandboxTools, {
    setupContext: run.setupContext,
    model: languageModel,
    selectedModel: model,
    onUsageStep: (step) => {
      additionalUsage.push({ modelId: model.modelId, step });
    },
  }).pipe(
    Effect.timed,
    Effect.map(([duration, result]) => {
      timing.subAgentMs += Duration.toMillis(duration);
      return result;
    }),
    Effect.provideContext(services),
  ));

  const turnMessages = withSandboxAgentSetupContext(
    withLatestPullRequestContext(
      messages,
      context.pullRequestCi ? formatPullRequestCiContext(context.pullRequestCi) : undefined,
    ),
    run.setupContext,
  );
  const streamOptions = yield* agentStreamOptions({
    model: languageModel,
    selectedModel: model,
    instructions: run.instructions,
    messages: turnMessages,
    tools,
    signal,
  });

  const mountedDrive = run.drive;
  return {
    saveDrive: drive && mountedDrive ? drive.save(mountedDrive) : Effect.succeed(!drive),
    options: {
      ...streamOptions,
      stopWhen: isStepCount(MAX_AGENT_STEPS),
      experimental_transform: smoothStream({ chunking: "word", delayInMs: null }),
    },
    usage: Effect.fn("AgentTurn.usage")(function* (steps: readonly AssistantUsageStep[]) {
      const completedAt = yield* Clock.currentTimeMillis;
      const metadata = createAssistantUsageMetadata(steps, model.modelId, startedAt, completedAt, additionalUsage);
      yield* Effect.logInfo("agent run usage").pipe(Effect.annotateLogs({
        threadId: context.threadId,
        modelId: model.modelId,
        ...usageLogAttributes(metadata),
      }));
      return metadata;
    }),
    metrics: Effect.fn("AgentTurn.metrics")(function* (steps: readonly AssistantUsageStep[]) {
      const completedAt = yield* Clock.currentTimeMillis;
      return createAgentRunMetrics([
        {
          role: "builder",
          model,
          durationMs: completedAt - timing.buildStartedAt,
          steps,
          ciFix: context.pullRequestCi?.state === "open" && context.pullRequestCi.checks.failed > 0
            ? { pullRequestNumber: context.pullRequestCi.number, headSha: context.pullRequestCi.headSha, startedAt: timing.buildStartedAt }
            : undefined,
        },
        { role: "subAgent", model, durationMs: timing.subAgentMs, steps: additionalUsage.map((source) => source.step) },
      ]);
    }),
  };
});

export type AgentTurn = Effect.Success<ReturnType<typeof makeAgentTurn>>;
