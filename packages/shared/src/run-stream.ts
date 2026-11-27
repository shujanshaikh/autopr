/// <reference lib="dom" />

import { parseJsonEventStream, uiMessageChunkSchema, type UIMessageChunk } from "ai";
import { Duration, Effect, Ref, Schedule, Schema, Stream } from "effect";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { isRetryableStatus } from "./retryable-status";

export const TRIGGER_RUN_ID_HEADER = "x-trigger-run-id";
export const ASSISTANT_MESSAGE_ID_HEADER = "x-assistant-message-id";

export type RunStreamStatus = "connecting" | "reconnecting" | "streaming";

export class RunStreamBadStatus extends Schema.TaggedError<RunStreamBadStatus>()("RunStreamBadStatus", {
  status: Schema.Number,
  body: Schema.String,
}) {
  override get message() {
    return `Failed to reconnect to agent: ${this.status} ${this.body}`.trimEnd();
  }
}

export class RunStreamReadFailed extends Schema.TaggedError<RunStreamReadFailed>()("RunStreamReadFailed", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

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

export class RunStreamError extends Schema.TaggedError<RunStreamError>()("RunStreamError", {
  reason: Schema.Union([RunStreamBadStatus, RunStreamReadFailed, RunStreamRetriesExhausted]),
}) {
  override get message() {
    return this.reason.message;
  }
}

class EmptyRead extends Schema.TaggedError<EmptyRead>()("EmptyRead", {}) {}

const readFailed = (cause: unknown) => new RunStreamError({ reason: new RunStreamReadFailed({ cause }) });

const isRetryable = (error: RunStreamError | EmptyRead) =>
  error._tag === "EmptyRead"
  || error.reason._tag === "RunStreamReadFailed"
  || (error.reason._tag === "RunStreamBadStatus" && isRetryableStatus(error.reason.status));

export interface RunChunksOptions<E, R> {
  readonly request: (startIndex: number) => Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>;
  readonly startIndex?: number;
  readonly maxConsecutiveErrors?: number;
  readonly reconnectDelay?: Duration.Input;
  readonly onStatus?: (status: RunStreamStatus) => Effect.Effect<void>;
}

const responseChunks = (response: HttpClientResponse.HttpClientResponse) =>
  Stream.fromReadableStream({
    evaluate: () =>
      parseJsonEventStream({ stream: Stream.toReadableStream(response.stream), schema: uiMessageChunkSchema }),
    onError: readFailed,
  }).pipe(Stream.mapEffect((chunk) => (chunk.success ? Effect.succeed(chunk.value) : Effect.fail(readFailed(chunk.error)))));

export const runChunks = <E, R>(options: RunChunksOptions<E, R>): Stream.Stream<UIMessageChunk, RunStreamError, R> => {
  const maxConsecutiveErrors = options.maxConsecutiveErrors ?? Number.POSITIVE_INFINITY;
  const onStatus = options.onStatus ?? (() => Effect.void);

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
        Stream.forever,
        Stream.tap(() => Ref.update(chunkIndex, (index) => index + 1)),
        Stream.takeUntil((chunk) => chunk.type === "finish"),
        Stream.retry(backoff),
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
