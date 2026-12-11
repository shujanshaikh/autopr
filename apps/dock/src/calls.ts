import { type DockError, splitChunks } from "@autopr/shared/dock";
import { DockOpFromJson } from "@autopr/shared/dock-protocol";
import { Array, Bytes, Cause, Deferred, Effect, Exit, Option, Queue, Ref, Schema, Semaphore } from "effect";

import { dockError, DockFailure } from "./errors";
import { perform } from "./ops";
import type { RelayError } from "./relay";

const FLUSH_EVERY = "150 millis";
const CANCEL_GRACE = "3 seconds";
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
const MAX_WAITING_PARTS = 64;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

interface OutputPart {
  readonly stream: "stdout" | "stderr" | undefined;
  readonly data: Uint8Array;
}

export interface OutputChunk {
  readonly seq: number;
  readonly stream?: "stdout" | "stderr";
  readonly data: ArrayBuffer;
}

export interface FinishedCall {
  readonly chunks: OutputChunk[];
  readonly result?: string;
  readonly error?: DockError;
}

export interface CallRelay {
  readonly claim: (callId: string) => Effect.Effect<{ readonly op: string; readonly input: ArrayBuffer[] } | null, RelayError>;
  readonly emit: (callId: string, chunks: OutputChunk[]) => Effect.Effect<unknown, RelayError>;
  readonly finish: (callId: string, finished: FinishedCall) => Effect.Effect<unknown, RelayError>;
}

const inBatches = (chunks: readonly OutputChunk[]) => {
  const batches: OutputChunk[][] = [];
  let bytes = MAX_BATCH_BYTES;
  for (const chunk of chunks) {
    bytes += chunk.data.byteLength;
    if (bytes > MAX_BATCH_BYTES) {
      batches.push([]);
      bytes = chunk.data.byteLength;
    }
    batches.at(-1)!.push(chunk);
  }
  return batches;
};

const inChunks = (parts: ReadonlyArray<OutputPart>) => Array.isReadonlyArrayNonEmpty(parts)
  ? Array.flatMap(Array.groupWith(parts, (one, other) => one.stream === other.stream), (run) =>
    splitChunks(Bytes.concat(run.map(({ data }) => data))).map((data): OutputPart => ({ stream: run[0].stream, data })))
  : [];

const makeOutput = Effect.fnUntraced(function* (send: (chunks: OutputChunk[]) => Effect.Effect<unknown, RelayError>) {
  const waiting = yield* Effect.acquireRelease(Queue.bounded<OutputPart>(MAX_WAITING_PARTS), Queue.shutdown);
  const sending = yield* Semaphore.make(1);
  const failure = yield* Deferred.make<never, RelayError>();
  const size = yield* Ref.make({ kept: 0, dropped: 0 });
  const nextSeq = yield* Ref.make(0);

  const push = Effect.fnUntraced(function* (stream: OutputPart["stream"], data: Uint8Array) {
    const part = yield* Ref.modify(size, ({ kept, dropped }) => {
      const fitting = data.subarray(0, MAX_OUTPUT_BYTES - kept);
      return [fitting, { kept: kept + fitting.byteLength, dropped: dropped + data.byteLength - fitting.byteLength }];
    });
    if (part.byteLength > 0) yield* Queue.offer(waiting, { stream, data: part });
  });

  const numbered = (parts: ReadonlyArray<OutputPart>) => Ref.modify(nextSeq, (first) => [
    parts.map(({ stream, data }, index): OutputChunk => ({ seq: first + index, ...(stream ? { stream } : {}), data: new Uint8Array(data).buffer })),
    first + parts.length,
  ]);

  const sendAll = (batches: OutputChunk[][]) => Effect.forEach(batches, send, { discard: true }).pipe(
    Effect.tapError((error) => Deferred.fail(failure, error)),
  );

  const flush = Effect.gen(function* () {
    const parts = yield* Queue.clear(waiting);
    yield* sendAll(inBatches(yield* numbered(inChunks(parts))));
  });
  yield* Effect.sleep(FLUSH_EVERY).pipe(
    Effect.andThen(Semaphore.withPermit(sending, flush)),
    Effect.forever,
    Effect.forkScoped,
  );

  const last = Semaphore.withPermit(sending, Effect.gen(function* () {
    if (yield* Deferred.isDone(failure)) return yield* Deferred.await(failure);
    const parts = inChunks(yield* Queue.clear(waiting));
    const { dropped } = yield* Ref.get(size);
    const notice: OutputPart[] = dropped > 0
      ? [{ stream: "stderr", data: new TextEncoder().encode(`\n[${dropped} bytes of output left out]\n`) }]
      : [];
    const batches = inBatches(yield* numbered([...parts, ...notice]));
    const held = batches.pop() ?? [];
    yield* sendAll(batches);
    return held;
  }));

  return { push, last, failed: Deferred.await(failure) };
});

export const handleCall = Effect.fn("handleCall")(function* (relay: CallRelay, callId: string, folders: readonly string[]) {
  return yield* Effect.uninterruptibleMask(Effect.fnUntraced(function* (restore) {
    const claimed = yield* restore(relay.claim(callId));
    if (!claimed) return Option.none();
    const request = Option.getOrUndefined(yield* Effect.option(Schema.decodeEffect(DockOpFromJson)(claimed.op)));
    const op = request?.op ?? "unknown";
    const output = yield* makeOutput((chunks) => relay.emit(callId, chunks));
    const work = request ? perform(request, {
      folders,
      input: Bytes.concat(claimed.input.map((chunk) => new Uint8Array(chunk))),
      onOutput: output.push,
    }) : new DockFailure({
      code: "failed",
      message: "This version of the dock does not know that request. Run the installer again to update it.",
    });
    const exit = yield* Effect.exit(restore(Effect.raceFirst(work, output.failed)));
    const outcome = Exit.match(exit, {
      onSuccess: (result) => ({ result }),
      onFailure: (cause) => ({ error: dockError(cause) }),
    });
    const finish = output.last.pipe(
      Effect.match({
        onSuccess: (chunks): FinishedCall => ({ chunks, ...outcome }),
        onFailure: (error): FinishedCall => ({ chunks: [], error: dockError(Cause.fail(error)) }),
      }),
      Effect.tap((finished) => relay.finish(callId, finished)),
    );
    if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) {
      yield* Effect.timeoutOption(Effect.interruptible(finish), CANCEL_GRACE);
      return Option.some({ op, failure: "cancelled" });
    }
    const { error } = yield* restore(finish);
    return Option.some({ op, failure: error?.message });
  }));
}, Effect.scoped);
