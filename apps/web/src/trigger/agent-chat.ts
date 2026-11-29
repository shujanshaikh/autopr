import { api } from "@autopr/backend/convex/_generated/api";
import { chat } from "@trigger.dev/sdk/ai";
import { streamText, type UIMessage } from "ai";
import { Effect, Exit, Schema, Scope } from "effect";
import { z } from "zod";

import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import { compactPromptMessagesForModel } from "#/lib/agent-message-compaction";
import {
  agentRunIssueFromError,
  displayAgentError,
} from "#/lib/agent-run-issue";
import { makeAgentTurnDrive } from "#/lib/agent-drive";
import { makeAgentTurn, makeAgentTurnTools, type AgentTurnTools } from "#/lib/agent-turn";
import type { AssistantUsageMetadata } from "#/lib/agent-usage";
import {
  sanitizeAssistantPartsForPersistence,
  sanitizeStoppedAssistantParts,
  toUIMessage,
  type StoredMessageRow,
} from "#/lib/chat-messages";
import { isAgentReasoningEffortSupported } from "@autopr/backend/convex/lib/agentModels";
import { CLAUDE_REASONING_EFFORTS } from "@autopr/backend/convex/lib/claudeModels";
import { REASONING_EFFORTS } from "@autopr/backend/convex/lib/codexModels";
import { GROK_REASONING_EFFORTS } from "@autopr/backend/convex/lib/grokModels";
import {
  AGENT_CHAT_TASK_ID,
  type AgentChatClientData,
} from "#/lib/trigger-agent-contract";
import { AgentConvex } from "#/trigger/convex";
import { WorkerRuntime } from "#/trigger/runtime";

const turnToolsBySet = new WeakMap<object, AgentTurnTools>();
const turnScopes = new Map<string, Scope.Closeable>();
const turnDriveSaves = new Map<string, Effect.Effect<void>>();

const saveTurnDrive = (chatId: string) => Effect.suspend(() => {
  const save = turnDriveSaves.get(chatId);
  turnDriveSaves.delete(chatId);
  return save ?? Effect.void;
});

const closeTurnScope = (chatId: string, only?: Scope.Closeable) => Effect.suspend(() => {
  const scope = turnScopes.get(chatId);
  if (!scope || (only && scope !== only)) return Effect.void;
  turnScopes.delete(chatId);
  return Scope.close(scope, Exit.void);
});

export class AgentChatContextError extends Schema.TaggedError<AgentChatContextError>()("AgentChatContextError", {
  message: Schema.String,
}) {}

const agentChatClientDataSchema = z.object({
  projectId: z.string().min(1),
  threadId: z.string().min(1),
  sandboxCacheKey: z.string().min(1),
  sandboxId: z.string().min(1).optional(),
  sandboxWorkDir: z.string().min(1),
  machineContext: z.string().optional(),
  repoUrl: z.string().min(1).optional(),
  repoBranch: z.string().min(1).optional(),
  persistenceToken: z.string().min(1),
  demoEnabled: z.boolean().optional(),
  computerUseEnabled: z.boolean().optional(),
  subAgentsEnabled: z.boolean().optional(),
  pullRequestCi: z.object({
    number: z.number(),
    title: z.string(),
    url: z.string(),
    state: z.enum(["open", "closed", "merged"]),
    draft: z.boolean(),
    headSha: z.string(),
    baseRef: z.string(),
    headRef: z.string(),
    mergeConflicts: z.boolean().optional(),
    checks: z.object({
      total: z.number(),
      passed: z.number(),
      failed: z.number(),
      pending: z.number(),
      neutral: z.number(),
      truncated: z.boolean(),
    }),
    failures: z.array(z.object({
      name: z.string(),
      description: z.string(),
      url: z.string().optional(),
      summary: z.string().optional(),
      annotations: z.array(z.string()).optional(),
      logTail: z.string().optional(),
    })),
  }).optional(),
  model: z.discriminatedUnion("provider", [
    z.object({
      provider: z.literal("openai-codex"),
      modelId: z.string().min(1),
      reasoningEffort: z.enum(REASONING_EFFORTS),
      promptCacheKey: z.string().min(1).optional(),
      credentialsGrantId: z.string().min(1),
      credentialsGrantContext: z.object({
        userId: z.string().min(1),
        taskId: z.literal(AGENT_CHAT_TASK_ID),
        contextId: z.string().min(1),
      }),
    }),
    z.object({
      provider: z.literal("xai"),
      modelId: z.string().min(1),
      reasoningEffort: z.enum(GROK_REASONING_EFFORTS).optional(),
      promptCacheKey: z.string().min(1).optional(),
      credentialsGrantId: z.string().min(1),
      credentialsGrantContext: z.object({
        userId: z.string().min(1),
        taskId: z.literal(AGENT_CHAT_TASK_ID),
        contextId: z.string().min(1),
      }),
    }).superRefine((model, context) => {
      if (model.reasoningEffort && !isAgentReasoningEffortSupported(model, model.reasoningEffort)) {
        context.addIssue({
          code: "custom",
          path: ["reasoningEffort"],
          message: `${model.reasoningEffort} reasoning is not supported by ${model.modelId}.`,
        });
      }
    }),
    z.object({
      provider: z.literal("anthropic"),
      modelId: z.string().min(1),
      reasoningEffort: z.enum(CLAUDE_REASONING_EFFORTS),
      promptCacheKey: z.string().min(1).optional(),
      credentialsGrantContext: z.object({
        userId: z.string().min(1),
        taskId: z.literal(AGENT_CHAT_TASK_ID),
        contextId: z.string().min(1),
      }),
    }),
  ]),
}) satisfies z.ZodType<AgentChatClientData>;

const turnState = chat.local<{
  usageMetadata?: AssistantUsageMetadata;
}>({ id: "autopr-agent-turn" });

const requireClientData = (clientData: AgentChatClientData | undefined, chatId: string) =>
  !clientData || clientData.threadId !== chatId
    ? Effect.fail(new AgentChatContextError({ message: "The authenticated agent context does not match this chat session." }))
    : Effect.succeed(clientData);

export const agentChatTask = chat.agent({
  id: AGENT_CHAT_TASK_ID,
  machine: "small-1x",
  maxTurns: 1_000,
  turnTimeout: "1h",
  idleTimeoutInSeconds: 30,
  exitAfterPreloadIdle: true,
  clientDataSchema: agentChatClientDataSchema,
  onBoot: () => {
    turnState.init({});
  },
  tools: ({ chatId, clientData }) => WorkerRuntime.runPromise(Effect.gen(function* () {
    const turnTools = yield* makeAgentTurnTools(yield* requireClientData(clientData, chatId));
    turnToolsBySet.set(turnTools.tools, turnTools);
    return turnTools.tools;
  })),
  hydrateMessages: ({ chatId, clientData, incomingMessages }) => WorkerRuntime.runPromise(Effect.gen(function* () {
    const trusted = yield* requireClientData(clientData, chatId);
    const messages = yield* AgentConvex.use((convex) => convex.action(api.messages.hydrateThreadFromAgentSession, {
      threadId: chatId,
      persistenceToken: trusted.persistenceToken,
      incomingMessages,
    }));

    return messages.flatMap((message: StoredMessageRow) => {
      const uiMessage = toUIMessage(message);
      return uiMessage.role !== "assistant" || uiMessage.parts.length > 0
        ? [uiMessage]
        : [];
    });
  })),
  onTurnStart: ({ chatId, clientData, runId }) => WorkerRuntime.runPromise(Effect.gen(function* () {
    const trusted = yield* requireClientData(clientData, chatId);
    turnState.usageMetadata = undefined;
    yield* AgentConvex.use((convex) => convex.action(api.threads.markAgentSessionTurnStartedFromAgent, {
      threadId: chatId,
      persistenceToken: trusted.persistenceToken,
      runId,
      sandboxId: trusted.sandboxId,
    }));
  })),
  prepareMessages: ({ messages }) => compactPromptMessagesForModel(messages),
  uiMessageStreamOptions: {
    onError: displayAgentError,
  },
  onBeforeTurnComplete: ({ writer }) => {
    if (turnState.usageMetadata) {
      writer.write({
        type: "message-metadata",
        messageMetadata: turnState.usageMetadata,
      });
    }
  },
  onTurnComplete: ({
    chatId,
    clientData,
    ctx,
    error,
    lastEventId,
    responseMessage,
    runId,
    stopped,
  }) => WorkerRuntime.runPromise(Effect.gen(function* () {
    yield* saveTurnDrive(chatId);
    yield* closeTurnScope(chatId);
    const trusted = yield* requireClientData(clientData, chatId);
    const persistedResponse: UIMessage | undefined = responseMessage
      ? {
          ...responseMessage,
          parts:
            stopped || error
              ? sanitizeStoppedAssistantParts(responseMessage.parts)
              : sanitizeAssistantPartsForPersistence(responseMessage.parts),
          metadata: turnState.usageMetadata ?? responseMessage.metadata,
        }
      : undefined;
    const issue = error ? yield* agentRunIssueFromError(error, runId, ctx.attempt.number) : undefined;

    yield* AgentConvex.use((convex) => convex.action(api.messages.completeAgentSessionTurnFromAgent, {
      threadId: chatId,
      persistenceToken: trusted.persistenceToken,
      runId,
      lastEventId,
      responseMessage: persistedResponse,
      issue,
    })).pipe(Effect.ensuring(revokeAgentModelGrant(trusted.model).pipe(
      Effect.catch((revokeError) => Effect.logError("Failed to revoke the model credential grant", revokeError)),
    )));
  })),
  run: ({ chatId, clientData, messages, signal, tools }) => WorkerRuntime.runPromise(Effect.gen(function* () {
    const trusted = yield* requireClientData(clientData, chatId);
    const turnTools = turnToolsBySet.get(tools);
    if (!turnTools) {
      return yield* new AgentChatContextError({ message: "The sub-agent runtime is unavailable for this chat turn." });
    }
    turnDriveSaves.delete(chatId);
    yield* closeTurnScope(chatId);
    const scope = yield* Scope.make();
    turnScopes.set(chatId, scope);
    signal.addEventListener("abort", () => {
      void WorkerRuntime.runPromise(closeTurnScope(chatId, scope));
    }, { once: true });
    const convex = yield* AgentConvex;
    const turn = yield* makeAgentTurn({
      context: trusted,
      turnTools,
      transport: "session",
      messages,
      signal,
      onSandboxReady: convex.action(api.threads.markSandboxAwakeFromAgent, {
        threadId: chatId,
        persistenceToken: trusted.persistenceToken,
      }).pipe(Effect.catch((error) => Effect.logWarning("Could not record that the sandbox is awake", error))),
      drive: yield* makeAgentTurnDrive({ threadId: chatId, persistenceToken: trusted.persistenceToken }),
    }).pipe(
      Scope.provide(scope),
      Effect.onExit((exit) => Exit.isSuccess(exit) ? Effect.void : closeTurnScope(chatId, scope)),
    );

    turnDriveSaves.set(chatId, Effect.asVoid(turn.saveDrive));

    return streamText({
      ...chat.toStreamTextOptions({ tools }),
      ...turn.options,
      onEnd: ({ steps }) => {
        turnState.usageMetadata = WorkerRuntime.runSync(turn.usage(steps));
      },
    });
  }), { signal }),
});
