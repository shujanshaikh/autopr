import { api } from "@autopr/backend/convex/_generated/api";
import { task } from "@trigger.dev/sdk";
import { fetchAction } from "convex/nextjs";
import { streamText } from "ai";

import { createAgentTurnTools, startAgentTurn } from "#/lib/agent-turn";
import type { AssistantUsageMetadata } from "#/lib/agent-usage";
import { finalizeAgentUIMessageStream } from "#/lib/agent-ui-stream";
import {
  agentRunIssueFromError,
  type AgentRunIssue,
} from "#/lib/agent-run-issue";
import { responseMessagesToAssistantParts } from "#/lib/chat-messages";
import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import {
  AGENT_TASK_ID,
  type AgentTaskOptions,
  type AgentTaskPayload,
} from "#/lib/trigger-agent-contract";
import { convexOptions } from "#/trigger/convex";
import { agentUIStream } from "#/trigger/streams";

interface AssistantPersistenceOptions {
  persistenceToken: string;
  threadId: string;
  assistantMessageId: string;
}

function isPersistenceUnauthenticatedError(error: unknown) {
  return error instanceof Error && /unauthorized/i.test(error.message);
}

function isCancellation(error: unknown, signal: AbortSignal) {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

async function patchAssistantMessage({
  persistenceToken,
  threadId,
  assistantMessageId,
  parts,
  metadata,
}: AssistantPersistenceOptions & {
  parts: unknown[];
  metadata?: AssistantUsageMetadata;
}) {
  await fetchAction(
    api.messages.patchAssistantFromAgent,
    { threadId, assistantMessageId, persistenceToken, parts, metadata },
    convexOptions(),
  );
}

async function markAgentRunFinished({
  persistenceToken,
  threadId,
  assistantMessageId,
  runId,
}: AssistantPersistenceOptions & {
  runId: string;
}) {
  await fetchAction(
    api.threads.markRunFinishedFromAgent,
    { threadId, assistantMessageId, persistenceToken, runId },
    convexOptions(),
  );
}

const releasedGrants = new WeakMap<AgentTaskPayload, Promise<void>>();

/**
 * run, onFailure, and onCancel each receive the same payload object and each
 * must leave the grant revoked, so the grant is revoked once per payload.
 */
function releaseAgentModelGrant(payload: AgentTaskPayload) {
  let released = releasedGrants.get(payload);
  if (!released) {
    released = revokeAgentModelGrant(payload.options.model).catch((error) => {
      console.error("Failed to revoke the model credential grant", error);
    });
    releasedGrants.set(payload, released);
  }
  return released;
}

async function recordAgentRunIssue({
  persistenceToken,
  threadId,
  assistantMessageId,
  issue,
}: AssistantPersistenceOptions & {
  issue: AgentRunIssue;
}) {
  await fetchAction(
    api.threads.recordAgentRunIssueFromAgent,
    { threadId, assistantMessageId, persistenceToken, issue },
    convexOptions(),
  );
}

function getAssistantPersistenceOptions(options: AgentTaskOptions): AssistantPersistenceOptions | null {
  if (!options.persistenceToken || !options.threadId || !options.assistantMessageId) {
    return null;
  }

  return {
    persistenceToken: options.persistenceToken,
    threadId: options.threadId,
    assistantMessageId: options.assistantMessageId,
  };
}

async function reportAgentFailure(
  options: AgentTaskOptions,
  error: unknown,
  runId: string,
  attempt: number,
) {
  const persistence = getAssistantPersistenceOptions(options);
  if (!persistence) {
    return false;
  }

  try {
    await recordAgentRunIssue({
      ...persistence,
      issue: agentRunIssueFromError(error, runId, attempt),
    });
    return true;
  } catch (recordError) {
    if (!isPersistenceUnauthenticatedError(recordError)) {
      console.error("Failed to record agent run issue", recordError);
    }
    return false;
  }
}

async function finishCancelledAgentRun(options: AgentTaskOptions, runId: string) {
  const persistence = getAssistantPersistenceOptions(options);
  const [streamResult, persistenceResult] = await Promise.allSettled([
    agentUIStream.append({ type: "finish" }),
    persistence
      ? markAgentRunFinished({
          ...persistence,
          runId,
        })
      : Promise.resolve(),
  ]);

  if (streamResult.status === "rejected") {
    console.error("Failed to close cancelled assistant stream", streamResult.reason);
  }

  if (
    persistenceResult.status === "rejected" &&
    !isPersistenceUnauthenticatedError(persistenceResult.reason)
  ) {
    console.error("Failed to mark cancelled agent run as finished", persistenceResult.reason);
  }
}

async function runAgentTask(
  { messages: inputMessages, options }: AgentTaskPayload,
  runId: string,
  attempt: number,
  signal: AbortSignal,
) {
  const persistence = getAssistantPersistenceOptions(options);
  let persistenceFinished = false;
  let streamFinished = false;

  if (options.assistantMessageId) {
    await agentUIStream.append({
      type: "start",
      messageId: options.assistantMessageId,
    });
  }

  try {
    const turnTools = await createAgentTurnTools(options);
    const turn = await startAgentTurn({
      context: options,
      turnTools,
      transport: "task",
      messages: inputMessages,
      signal,
    });
    const result = streamText(turn.options);
    const uiStream = finalizeAgentUIMessageStream(
      result.toUIMessageStream({
        sendStart: !options.assistantMessageId,
        sendFinish: false,
      }),
      async () => turn.usage(await result.steps),
      async (metadata) => {
        if (!persistence) {
          return;
        }

        await patchAssistantMessage({
          ...persistence,
          parts: responseMessagesToAssistantParts(await result.responseMessages),
          metadata,
        });
      },
    );
    const streamed = agentUIStream.pipe(
      uiStream,
      { signal },
    );

    await streamed.waitUntilComplete();

    streamFinished = true;
    if (!persistence) {
      return;
    }

    try {
      await markAgentRunFinished({
        ...persistence,
        runId,
      });
      persistenceFinished = true;
    } catch (error) {
      if (!isPersistenceUnauthenticatedError(error)) {
        throw error;
      }
    }
  } catch (error) {
    if (persistence && !isCancellation(error, signal)) {
      persistenceFinished = await reportAgentFailure(options, error, runId, attempt);
    }

    throw error;
  } finally {
    if (!streamFinished && !signal.aborted) {
      try {
        await agentUIStream.append({ type: "finish" });
        streamFinished = true;
      } catch (error) {
        console.error("Failed to close assistant stream", error);
      }
    }

    if (persistence && !persistenceFinished) {
      try {
        await markAgentRunFinished({
          ...persistence,
          runId,
        });
      } catch (error) {
        if (!isPersistenceUnauthenticatedError(error) && !signal.aborted) {
          throw error;
        }
      }
    }
  }
}

export const agentTask = task<typeof AGENT_TASK_ID, AgentTaskPayload, { ok: true }>({
  id: AGENT_TASK_ID,
  machine: "small-1x",
  retry: {
    // Retrying an LLM stream would replay UI chunks that were already delivered.
    // The AI provider still retries transient model requests within this run.
    maxAttempts: 1,
  },
  onFailure: async ({ payload, error, ctx, signal }) => {
    try {
      // Trigger.dev can reach onFailure after its cancellation signal aborts
      // task code. A user-requested stop must not become a run issue.
      if (isCancellation(error, signal)) {
        return;
      }

      await reportAgentFailure(payload.options, error, ctx.run.id, ctx.attempt.number);
    } finally {
      await releaseAgentModelGrant(payload);
    }
  },
  onCancel: async ({ payload, ctx }) => {
    // Trigger waits for onCancel hooks (within its cancellation timeout),
    // making this more reliable than depending on task finally blocks while
    // the managed worker is being torn down.
    try {
      await finishCancelledAgentRun(payload.options, ctx.run.id);
    } finally {
      await releaseAgentModelGrant(payload);
    }
  },
  run: async (payload: AgentTaskPayload, { ctx, signal }) => {
    try {
      await runAgentTask(payload, ctx.run.id, ctx.attempt.number, signal);
      return { ok: true as const };
    } finally {
      await releaseAgentModelGrant(payload);
    }
  },
});
