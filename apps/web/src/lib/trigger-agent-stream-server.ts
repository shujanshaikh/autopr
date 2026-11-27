import "@tanstack/react-start/server-only";

import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";

import { ApiError, flatErrorResponse } from "#/lib/api-route-server";
import {
  isTriggerNotFoundError,
  lookupTriggerAgentRun,
  reconcileThreadWithTriggerRun,
  retrieveTriggerAgentRun,
  type TriggerAgentRun,
  type TriggerAgentRunLookup,
} from "#/lib/trigger-agent-run-server";
import { agentUIStream } from "#/trigger/streams";

const REALTIME_REQUEST_TIMEOUT_SECONDS = 55;
const TRIGGER_RUN_VISIBILITY_GRACE_MS = 30_000;

export function isTriggerRunVisibilityPending(
  thread: { currentRunId?: string; updatedAt: number },
  runId: string,
  now = Date.now(),
) {
  return thread.currentRunId === runId
    && now - thread.updatedAt < TRIGGER_RUN_VISIBILITY_GRACE_MS;
}

function finishedUIMessageStream() {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.enqueue({ type: "finish" });
      controller.close();
    },
  });
}

function emptyUIMessageStream() {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.close();
    },
  });
}

export function ensureTerminalRunFinishes(
  stream: ReadableStream<UIMessageChunk> & AsyncIterable<UIMessageChunk>,
  runId: string,
  onTerminal?: (run: TriggerAgentRun | null) => void | Promise<void>,
  retrieveRun: (runId: string) => Promise<TriggerAgentRun | null> = retrieveTriggerAgentRun,
) {
  return new ReadableStream<UIMessageChunk>({
    async start(controller) {
      let gotFinish = false;

      try {
        for await (const chunk of stream) {
          if (chunk.type === "finish" && !gotFinish) {
            gotFinish = true;
          }
          controller.enqueue(chunk);
          if (gotFinish) {
            // Expose the app-level finish immediately. Convex reconciliation
            // can take seconds during a transient outage, but it must not keep
            // the client in its streaming state after generation has ended.
            await onTerminal?.(null);
            // Trigger realtime reads can remain open until their request
            // timeout even after the app stream has emitted finish. Breaking
            // here cancels that upstream read and closes the HTTP response now.
            break;
          }
        }

        if (!gotFinish) {
          const run = await retrieveRun(runId);
          if (!run || run.isCompleted) {
            await onTerminal?.(run);
            controller.enqueue({ type: "finish" });
          }
        }

        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return stream.cancel(reason);
    },
  });
}

type StreamThread = { projectId: string; threadId: string; currentRunId?: string; updatedAt: number };

/**
 * Streams a thread run's UI message chunks from `startIndex`, so a client can
 * reconnect mid-run. A run Trigger.dev cannot read yet keeps the client attached
 * with an empty stream; a run that is gone settles the thread and finishes.
 */
export async function agentRunStreamResponse(options: {
  thread: StreamThread;
  runId: string;
  startIndex: number;
  signal: AbortSignal;
}) {
  const { thread, runId } = options;
  const lookup = await lookupTriggerAgentRun(runId, thread);
  if (lookup.status !== "found") return await unreadableRunResponse(thread, runId, lookup);

  try {
    const stream = await agentUIStream.read(runId, {
      startIndex: options.startIndex,
      timeoutInSeconds: REALTIME_REQUEST_TIMEOUT_SECONDS,
      signal: options.signal,
    });
    return createUIMessageStreamResponse({
      stream: ensureTerminalRunFinishes(stream, runId, async (terminalRun) => {
        await reconcileThreadWithTriggerRun(thread.threadId, runId, terminalRun);
      }),
    });
  } catch (error) {
    if (!isTriggerNotFoundError(error)) throw error;
    return await unreadableRunResponse(thread, runId, await lookupTriggerAgentRun(runId, thread));
  }
}

async function unreadableRunResponse(thread: StreamThread, runId: string, lookup: TriggerAgentRunLookup) {
  if (
    (lookup.status === "found" && !lookup.run.isCompleted)
    || (lookup.status === "not-found" && isTriggerRunVisibilityPending(thread, runId))
  ) {
    return createUIMessageStreamResponse({ stream: emptyUIMessageStream() });
  }

  await reconcileThreadWithTriggerRun(thread.threadId, runId, lookup.status === "found" ? lookup.run : null);
  if (lookup.status === "mismatch") {
    return flatErrorResponse(new ApiError(404, "AGENT_RUN_NOT_FOUND", "Agent run not found."));
  }
  return createUIMessageStreamResponse({ stream: finishedUIMessageStream() });
}
