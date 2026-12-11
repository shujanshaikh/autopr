import { type DockOp, splitChunks } from "@autopr/shared/dock";
import { Array, Cause, Effect, Exit, Fiber, Queue, Semaphore } from "effect";

import { dockError } from "./errors";
import { type OpContext, perform } from "./ops";
import type { RelayError } from "./relay";

const FLUSH_EVERY = "150 millis";
const CANCEL_GRACE = "3 seconds";
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
const MAX_WAITING_PARTS = 64;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

type Stream = "stdout" | "stderr" | undefined;

export interface OutputChunk {
  readonly seq: number;
  readonly stream?: "stdout" | "stderr";
  readonly data: ArrayBuffer;
}

export interface FinishedCall {
  readonly chunks: OutputChunk[];
  readonly result?: string;
  readonly error?: ReturnType<typeof dockError>;
}

export interface CallRelay {
  readonly claim: (callId: string) => Effect.Effect<{ readonly op: string; readonly input: ArrayBuffer[] } | null, RelayError>;
  readonly emit: (callId: string, chunks: OutputChunk[]) => Effect.Effect<unknown, RelayError>;
  readonly finish: (callId: string, finished: FinishedCall) => Effect.Effect<unknown, RelayError>;
}

const joined = (parts: ReadonlyArray<Uint8Array>) => new Uint8Array(Buffer.concat(parts));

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

const makeOutput = Effect.fnUntraced(function* (capped: boolean, send: (chunks: OutputChunk[]) => Effect.Effect<unknown, RelayError>) {
  const waiting = yield* Queue.bounded<{ readonly stream: Stream; readonly data: Uint8Array }>(MAX_WAITING_PARTS);
  yield* Effect.addFinalizer(() => Queue.shutdown(waiting));
  const sending = yield* Semaphore.make(1);
  let kept = 0;
  let dropped = 0;
  let seq = 0;

  const push = (stream: Stream, data: Uint8Array) => Effect.suspend(() => {
    const part = capped ? data.subarray(0, Math.max(0, MAX_OUTPUT_BYTES - kept)) : data;
    kept += part.byteLength;
    dropped += data.byteLength - part.byteLength;
    return part.byteLength > 0 ? Effect.asVoid(Queue.offer(waiting, { stream, data: part })) : Effect.void;
  });

  const take = Effect.map(Queue.clear(waiting), (parts) => {
    if (parts.length === 0) return [];
    return Array.groupWith(parts as Array.NonEmptyArray<typeof parts[number]>, (one, other) => one.stream === other.stream)
      .flatMap((run) => splitChunks(joined(run.map((part) => part.data))).map((chunk): OutputChunk => {
        const stream = run[0].stream;
        return { seq: seq++, ...(stream ? { stream } : {}), data: chunk.buffer };
      }));
  });

  let failure: RelayError | undefined;
  const sendAll = (batches: OutputChunk[][]) => Effect.forEach(batches, send, { discard: true }).pipe(
    Effect.tapError((error) => Effect.sync(() => {
      failure = error;
    })),
  );

  const flushing = yield* Effect.sleep(FLUSH_EVERY).pipe(
    Effect.andThen(Semaphore.withPermit(sending, Effect.flatMap(take, (chunks) => sendAll(inBatches(chunks))))),
    Effect.forever,
    Effect.forkScoped,
  );

  const last = Semaphore.withPermit(sending, Effect.gen(function* () {
    if (failure) return yield* failure;
    const chunks = yield* take;
    if (dropped > 0) chunks.push({ seq: seq++, stream: "stderr", data: new TextEncoder().encode(`\n[${dropped} bytes of output left out]\n`).buffer });
    const batches = inBatches(chunks);
    const held = batches.pop() ?? [];
    yield* sendAll(batches);
    return held;
  }));

  return { push, last, failed: Fiber.join(flushing) };
});

export const handleCall = Effect.fn("handleCall")(function* (relay: CallRelay, callId: string, folders: readonly string[]) {
  return yield* Effect.uninterruptibleMask(Effect.fnUntraced(function* (restore) {
    const claimed = yield* restore(relay.claim(callId));
    if (!claimed) return undefined;
    const op = JSON.parse(claimed.op) as DockOp;
    const output = yield* makeOutput(op.op === "exec", (chunks) => relay.emit(callId, chunks));
    const context: OpContext = {
      folders,
      input: joined(claimed.input.map((chunk) => new Uint8Array(chunk))),
      onOutput: output.push,
    };
    const exit = yield* Effect.exit(restore(Effect.raceFirst(perform(op, context), output.failed)));
    const outcome = Exit.match(exit, {
      onSuccess: (result) => ({ result: JSON.stringify(result ?? null) }),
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
      return { op: op.op, failure: "cancelled" };
    }
    const { error } = yield* restore(finish);
    return { op: op.op, failure: error?.message };
  }));
}, Effect.scoped);
