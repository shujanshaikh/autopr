/// <reference lib="dom" />

import { parseJsonEventStream, uiMessageChunkSchema, type UIMessageChunk } from "ai";
import { Context, Duration, Effect, Ref, Schedule, Schema, Stream } from "effect";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { isRetryableStatus } from "./retryable-status";

export const MERGED_PARAM = "merged";

const POSITION_CHUNK = "data-position";

export const positionChunk = (index: number): UIMessageChunk => ({ type: POSITION_CHUNK, data: index });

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

export class RunStreamError extends Schema.TaggedError<RunStreamError>()("RunStreamError", {
  reason: Schema.Union([RunStreamBadStatus, RunStreamReadFailed]),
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
  readonly reconnectDelay?: Duration.Input;
  readonly onStatus?: (status: RunStreamStatus) => Effect.Effect<void>;
  readonly readSignal?: Effect.Effect<AbortSignal>;
}

const aborted = (signal: AbortSignal) => Effect.callback<void>((resume) => {
  const onAbort = () => resume(Effect.void);
  if (signal.aborted) return onAbort();
  signal.addEventListener("abort", onAbort, { once: true });
  return Effect.sync(() => signal.removeEventListener("abort", onAbort));
});

const responseChunks = (response: HttpClientResponse.HttpClientResponse, startIndex: number, signal: AbortSignal | undefined) =>
  Stream.fromReadableStream({
    evaluate: () =>
      parseJsonEventStream({ stream: Stream.toReadableStreamWith(response.stream, Context.empty(), { signal }), schema: uiMessageChunkSchema }),
    onError: readFailed,
  }).pipe(
    Stream.mapEffect((chunk) => (chunk.success ? Effect.succeed(chunk.value) : Effect.fail(readFailed(chunk.error)))),
    Stream.mapAccum(() => startIndex, (index, chunk) =>
      chunk.type === POSITION_CHUNK && "data" in chunk && typeof chunk.data === "number"
        ? [chunk.data, []]
        : [index + 1, [{ chunk, nextIndex: index + 1 }]]),
  );

export const runChunks = <E, R>(options: RunChunksOptions<E, R>): Stream.Stream<UIMessageChunk, RunStreamError, R> => {
  const onStatus = options.onStatus ?? (() => Effect.void);

  const backoff = Schedule.min([Schedule.exponential(options.reconnectDelay ?? 250), Schedule.spaced("2 seconds")]).pipe(
    Schedule.setInputType<RunStreamError | EmptyRead>(),
    Schedule.while(({ input }) => isRetryable(input)),
    Schedule.tap(({ input, attempt }) =>
      input._tag === "EmptyRead" || (attempt !== 1 && attempt % 5 !== 0)
        ? Effect.void
        : Effect.logError("Failed to read Trigger.dev agent stream", input),
    ),
  );

  return Stream.unwrap(
    Effect.gen(function* () {
      const chunkIndex = yield* Ref.make(0);
      const firstRead = yield* Ref.make(true);

      const openRead = Effect.fnUntraced(function* (signal: AbortSignal | undefined) {
        const startIndex = yield* Ref.get(chunkIndex);
        const first = yield* Ref.getAndSet(firstRead, false);
        yield* onStatus(startIndex === 0 && first ? "connecting" : "reconnecting");

        const response = yield* Effect.mapError(options.request(startIndex), readFailed);
        if (response.status < 200 || response.status >= 300) {
          const body = yield* Effect.orElseSucceed(response.text, () => "");
          return yield* new RunStreamError({ reason: new RunStreamBadStatus({ status: response.status, body }) });
        }
        yield* onStatus("streaming");
        return responseChunks(response, startIndex, signal);
      });

      const read = Effect.gen(function* () {
        const signal = options.readSignal && (yield* options.readSignal);
        const opened = openRead(signal);
        return Stream.unwrap(signal ? Effect.raceFirst(opened, Effect.as(aborted(signal), Stream.empty)) : opened).pipe(
          Stream.orElseIfEmpty(() => signal?.aborted ? Stream.empty : Stream.fail(new EmptyRead())),
        );
      });

      return Stream.unwrap(read).pipe(
        Stream.forever,
        Stream.tap(({ nextIndex }) => Ref.set(chunkIndex, nextIndex)),
        Stream.map(({ chunk }) => chunk),
        Stream.takeUntil((chunk) => chunk.type === "finish"),
        Stream.retry(backoff),
        Stream.catchTag("EmptyRead", (error) => Stream.die(error)),
      );
    }),
  );
};
