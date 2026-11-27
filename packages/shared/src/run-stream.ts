/// <reference lib="dom" />

import { parseJsonEventStream, uiMessageChunkSchema, type UIMessageChunk } from "ai";
import { Duration, Effect, Ref, Schedule, Schema, Stream } from "effect";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { isRetryableStatus } from "./retryable-status";

/** Set by the turn-start route: the Trigger.dev run whose stream carries the turn. */
export const TRIGGER_RUN_ID_HEADER = "x-trigger-run-id";
/** Set by the turn-start route: the assistant message the run writes. */
export const ASSISTANT_MESSAGE_ID_HEADER = "x-assistant-message-id";

export type RunStreamStatus = "connecting" | "reconnecting" | "streaming";

/** The server answered a run stream request with a non-2xx status. */
export class RunStreamBadStatus extends Schema.TaggedError<RunStreamBadStatus>()("RunStreamBadStatus", {
  status: Schema.Number,
  body: Schema.String,
}) {
  override get message() {
    return `Failed to reconnect to agent: ${this.status} ${this.body}`.trimEnd();
  }
}

/** A request, response body or chunk failed before the read finished. */
export class RunStreamReadFailed extends Schema.TaggedError<RunStreamReadFailed>()("RunStreamReadFailed", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** `attempts` consecutive reads failed; `last` is the final failure. */
export class RunStreamRetriesExhausted extends Schema.TaggedError<RunStreamRetriesExhausted>()(
  "RunStreamRetriesExhausted",
  {
    attempts: Schema.Number,
    last: Schema.Union([RunStreamBadStatus, RunStreamReadFailed]),
  },
) {
  override get message() {
    return `Failed to reconnect after ${this.attempts} consecutive errors. Last error: ${this.last.message}`;
  }
}

/**
 * Why a run stream stopped early. The stream itself only ends with a
 * non-retryable `RunStreamBadStatus` or `RunStreamRetriesExhausted`; recover
 * with `Effect.catchReason("RunStreamError", ...)`.
 */
export class RunStreamError extends Schema.TaggedError<RunStreamError>()("RunStreamError", {
  reason: Schema.Union([RunStreamBadStatus, RunStreamReadFailed, RunStreamRetriesExhausted]),
}) {
  override get message() {
    return this.reason.message;
  }
}

/** A read that closed before its first chunk. It backs off like a failure but never exhausts the retries. */
class EmptyRead extends Schema.TaggedError<EmptyRead>()("EmptyRead", {}) {}

const readFailed = (cause: unknown) => new RunStreamError({ reason: new RunStreamReadFailed({ cause }) });

const isRetryable = (error: RunStreamError | EmptyRead) =>
  error._tag === "EmptyRead"
  || error.reason._tag === "RunStreamReadFailed"
  || (error.reason._tag === "RunStreamBadStatus" && isRetryableStatus(error.reason.status));

export interface RunChunksOptions<E, R> {
  /**
   * Requests the stream from `startIndex`. Return the response whatever its
   * status: the reader decides which statuses retry. Any failure is retried.
   */
  readonly request: (startIndex: number) => Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>;
  readonly startIndex?: number;
  /** Consecutive failed reads before the stream fails. Unbounded by default. */
  readonly maxConsecutiveErrors?: number;
  /** First backoff delay; it doubles per consecutive failure, up to 2s. Defaults to 250ms. */
  readonly reconnectDelay?: Duration.Input;
  readonly onStatus?: (status: RunStreamStatus) => Effect.Effect<void>;
}

/** The UI message chunks of one response body, closing the body when the stream ends. */
const responseChunks = (response: HttpClientResponse.HttpClientResponse) =>
  Stream.fromReadableStream({
    evaluate: () =>
      parseJsonEventStream({ stream: Stream.toReadableStream(response.stream), schema: uiMessageChunkSchema }),
    onError: readFailed,
  }).pipe(Stream.mapEffect((chunk) => (chunk.success ? Effect.succeed(chunk.value) : Effect.fail(readFailed(chunk.error)))));

/**
 * Reads a run's indexed UI message stream until its `finish` chunk, reconnecting
 * from the next chunk index whenever a request closes or fails. A durable run
 * settles through the stream route, so only a non-retryable status ends the read
 * early; other failures back off from `reconnectDelay` up to 2s, logging the
 * first failure and every fifth. Interrupt the stream to stop reading.
 */
export const runChunks = <E, R>(options: RunChunksOptions<E, R>): Stream.Stream<UIMessageChunk, RunStreamError, R> => {
  const maxConsecutiveErrors = options.maxConsecutiveErrors ?? Number.POSITIVE_INFINITY;
  const onStatus = options.onStatus ?? (() => Effect.void);

  // `attempt` counts consecutive failures: Stream.retry restarts the schedule once a read yields a chunk.
  const backoff = Schedule.min([Schedule.exponential(options.reconnectDelay ?? 250), Schedule.spaced("2 seconds")]).pipe(
    Schedule.setInputType<RunStreamError | EmptyRead>(),
    Schedule.while(({ input }) => isRetryable(input)),
    Schedule.tap(({ input, attempt }) =>
      input._tag === "EmptyRead" || (attempt !== 1 && attempt % 5 !== 0)
        ? Effect.void
        : Effect.logError("Failed to read Trigger.dev agent stream", input),
    ),
    Schedule.while(({ input, attempt }) => input._tag === "EmptyRead" || attempt < maxConsecutiveErrors),
  );

  return Stream.unwrap(
    Effect.gen(function* () {
      const chunkIndex = yield* Ref.make(Math.max(0, options.startIndex ?? 0));
      const firstRead = yield* Ref.make(true);

      const openRead = Effect.gen(function* () {
        const startIndex = yield* Ref.get(chunkIndex);
        const first = yield* Ref.getAndSet(firstRead, false);
        yield* onStatus(startIndex === 0 && first ? "connecting" : "reconnecting");

        const response = yield* Effect.mapError(options.request(startIndex), readFailed);
        if (response.status < 200 || response.status >= 300) {
          const body = yield* Effect.orElseSucceed(response.text, () => "");
          return yield* new RunStreamError({ reason: new RunStreamBadStatus({ status: response.status, body }) });
        }
        yield* onStatus("streaming");
        return responseChunks(response);
      });

      return Stream.unwrap(openRead).pipe(
        Stream.orElseIfEmpty(() => Stream.fail(new EmptyRead())),
        // A read that closes after useful output reconnects at once; only failures back off.
        Stream.forever,
        Stream.tap(() => Ref.update(chunkIndex, (index) => index + 1)),
        Stream.takeUntil((chunk) => chunk.type === "finish"),
        Stream.retry(backoff),
        // The backoff never gives up on an empty read.
        Stream.catchTag("EmptyRead", (error) => Stream.die(error)),
        Stream.mapError((error) =>
          isRetryable(error) && error.reason._tag !== "RunStreamRetriesExhausted"
            ? new RunStreamError({
                reason: new RunStreamRetriesExhausted({ attempts: maxConsecutiveErrors, last: error.reason }),
              })
            : error,
        ),
      );
    }),
  );
};
