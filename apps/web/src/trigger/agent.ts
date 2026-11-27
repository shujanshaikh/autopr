import { api } from "@autopr/backend/convex/_generated/api";
import { AGENT_PERSISTENCE_GRANT_INVALID } from "@autopr/backend/convex/lib/agentPersistence";
import { isRecord } from "@autopr/shared/is-record";
import { task } from "@trigger.dev/sdk";
import { fetchAction } from "convex/nextjs";
import { ConvexError } from "convex/values";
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

type AssistantPersistenceOptions = Pick<AgentTaskOptions, "persistenceToken" | "threadId" | "assistantMessageId">;

/** The run already ended and consumed its persistence grant, so there is nothing left to record. */
function isPersistenceGrantInvalid(error: unknown) {
  return error instanceof ConvexError
    && isRecord(error.data)
    && error.data.code === AGENT_PERSISTENCE_GRANT_INVALID;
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
      // A later hook retries a failed revocation.
      releasedGrants.delete(payload);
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

async function reportAgentFailure(
  options: AgentTaskOptions,
  error: unknown,
  runId: string,
  attempt: number,
) {
  try {
    await recordAgentRunIssue({
      ...options,
      issue: agentRunIssueFromError(error, runId, attempt),
    });
    return true;
  } catch (recordError) {
    if (!isPersistenceGrantInvalid(recordError)) {
      console.error("Failed to record agent run issue", recordError);
    }
    return false;
  }
}

async function finishCancelledAgentRun(options: AgentTaskOptions, runId: string) {
  const [streamResult, persistenceResult] = await Promise.allSettled([
    agentUIStream.append({ type: "finish" }),
    markAgentRunFinished({ ...options, runId }),
  ]);

  if (streamResult.status === "rejected") {
    console.error("Failed to close cancelled assistant stream", streamResult.reason);
  }

  if (
    persistenceResult.status === "rejected" &&
    !isPersistenceGrantInvalid(persistenceResult.reason)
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
  let persistenceFinished = false;
  let streamFinished = false;

  await agentUIStream.append({
    type: "start",
    messageId: options.assistantMessageId,
  });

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
        sendStart: false,
        sendFinish: false,
      }),
      async () => turn.usage(await result.steps),
      async (metadata) => {
        await patchAssistantMessage({
          ...options,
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
    try {
      await markAgentRunFinished({ ...options, runId });
      persistenceFinished = true;
    } catch (error) {
      if (!isPersistenceGrantInvalid(error)) {
        throw error;
      }
    }
  } catch (error) {
    if (!isCancellation(error, signal)) {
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

    if (!persistenceFinished) {
      try {
        await markAgentRunFinished({ ...options, runId });
      } catch (error) {
        if (!isPersistenceGrantInvalid(error) && !signal.aborted) {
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
