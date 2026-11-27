/// <reference lib="dom" />

import { parseJsonEventStream, uiMessageChunkSchema, type UIMessageChunk } from "ai";

import { isRetryableStatus } from "./retryable-status";

/** Set by the turn-start route: the Trigger.dev run whose stream carries the turn. */
export const TRIGGER_RUN_ID_HEADER = "x-trigger-run-id";
/** Set by the turn-start route: the assistant message the run writes. */
export const ASSISTANT_MESSAGE_ID_HEADER = "x-assistant-message-id";

/** A run stream request the server answered with a non-2xx status. */
export class RunStreamResponseError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "RunStreamResponseError";
  }
}

export type RunStreamStatus = "connecting" | "reconnecting" | "streaming";

/**
 * Reads a run's indexed UI message stream until its `finish` chunk, reconnecting
 * from the next chunk index whenever a request closes or fails. A durable run
 * settles through the stream route, so only a non-retryable status ends the read
 * early; other failures back off from `reconnectDelayInMs` up to 2s. Returns
 * whether `finish` arrived and how many chunks were read.
 */
export async function* readRunChunks(options: {
  /** Requests the stream from `startIndex`. */
  request: (startIndex: number) => Promise<Response>;
  signal?: AbortSignal;
  startIndex?: number;
  maxConsecutiveErrors?: number;
  reconnectDelayInMs?: number;
  onStatus?: (status: RunStreamStatus) => void;
}): AsyncGenerator<UIMessageChunk, { finished: boolean; chunkIndex: number }> {
  const { signal, maxConsecutiveErrors = Number.POSITIVE_INFINITY, reconnectDelayInMs = 250 } = options;
  let chunkIndex = Math.max(0, options.startIndex ?? 0);
  let finished = false;
  let consecutiveErrors = 0;
  const backoff = () => waitForReconnect(Math.min(reconnectDelayInMs * 2 ** (consecutiveErrors - 1), 2_000), signal);

  while (!finished && !signal?.aborted) {
    options.onStatus?.(chunkIndex === 0 && consecutiveErrors === 0 ? "connecting" : "reconnecting");
    try {
      let receivedChunk = false;
      const response = await options.request(chunkIndex);
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new RunStreamResponseError(
          response.status,
          `Failed to reconnect to agent: ${response.status} ${body}`.trimEnd(),
        );
      }
      if (!response.body) {
        throw new Error("Failed to reconnect to agent: response body was empty");
      }

      // WebKit did not expose ReadableStream as an async iterable for a number
      // of iOS releases, so read through the reader API.
      const reader = parseJsonEventStream({ stream: response.body, schema: uiMessageChunkSchema }).getReader();
      options.onStatus?.("streaming");
      try {
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          if (!chunk.success) throw chunk.error;

          receivedChunk = true;
          // A disconnect after useful output is a new interruption, not another
          // strike against a run that is still making progress.
          consecutiveErrors = 0;
          chunkIndex += 1;
          if (chunk.value.type === "finish") finished = true;
          yield chunk.value;
          if (finished) break;
        }
      } finally {
        // Realtime reads can stay open after finish; cancel so the request closes now.
        if (finished) await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }

      if (!receivedChunk && !finished) {
        consecutiveErrors += 1;
        await backoff();
      } else {
        consecutiveErrors = 0;
      }
    } catch (error) {
      if (signal?.aborted) break;
      if (error instanceof RunStreamResponseError && !isRetryableStatus(error.status)) throw error;

      consecutiveErrors += 1;
      if (consecutiveErrors === 1 || consecutiveErrors % 5 === 0) {
        console.error("Failed to read Trigger.dev agent stream", error);
      }
      if (consecutiveErrors >= maxConsecutiveErrors) {
        throw new Error(
          `Failed to reconnect after ${maxConsecutiveErrors} consecutive errors. Last error: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      await backoff();
    }
  }

  return { finished, chunkIndex };
}

/** Exposes an async iterable as a stream that stops pulling once `signal` aborts. */
export function iterableToReadableStream<T>(iterable: AsyncIterable<T>, signal?: AbortSignal): ReadableStream<T> {
  const iterator = iterable[Symbol.asyncIterator]();

  return new ReadableStream<T>({
    async pull(controller) {
      if (signal?.aborted) {
        await iterator.return?.();
        controller.close();
        return;
      }

      try {
        const result = await iterator.next();
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

async function waitForReconnect(delayInMs: number, signal: AbortSignal | undefined) {
  if (delayInMs <= 0 || signal?.aborted) return;

  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timeout = setTimeout(finish, delayInMs);
    signal?.addEventListener("abort", finish, { once: true });
  });
}
