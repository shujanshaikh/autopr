import { join } from "node:path";

import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";

import { type FinishedCall, handleCall, type OutputChunk } from "./calls";
import { dockLayer, tempFolder } from "./device.test-helper";
import { WINDOWS } from "./paths";
import { RelayError } from "./relay";

const runCommand = Effect.fnUntraced(function* (command: string, emit: (chunks: OutputChunk[]) => Effect.Effect<unknown, RelayError>) {
  const root = yield* tempFolder;
  let finished: FinishedCall | undefined;
  yield* handleCall({
    claim: () => Effect.succeed({ op: JSON.stringify({ op: "exec", command, cwd: root, env: {}, timeoutMs: 20_000 }), input: [] }),
    emit: (_, chunks) => emit(chunks),
    finish: (_, result) => Effect.sync(() => {
      finished = result;
    }),
  }, "call-1", []).pipe(Effect.provide(dockLayer(join(root, "dock"))));
  return finished!;
});

describe("the output of a call", () => {
  it.live("fails the call when output could not be sent", () => Effect.gen(function* () {
    const finished = yield* runCommand("echo one; sleep 10; echo two", () => Effect.fail(new RelayError({ message: "Refused." })));
    expect(finished).toMatchObject({ error: { code: "failed", message: "Refused." } });
    expect(finished.result).toBeUndefined();
  }), 15_000);

  it.live("fails the call when the last output was still being sent", () => Effect.gen(function* () {
    const finished = yield* runCommand("echo one; sleep 0.3", () => Effect.andThen(Effect.sleep("2 seconds"), Effect.fail(new RelayError({ message: "Refused." }))));
    expect(finished).toMatchObject({ chunks: [], error: { code: "failed", message: "Refused." } });
  }), 15_000);

  it.live.skipIf(WINDOWS)("sends many short lines of both streams together", () => Effect.gen(function* () {
    const sent: number[] = [];
    yield* runCommand("for i in $(seq 1 30); do echo out; echo err >&2; sleep 0.01; done", (chunks) => Effect.sync(() => sent.push(chunks.length)));
    expect(Math.max(...sent)).toBeGreaterThan(4);
  }), 15_000);

  it.live("says how much it left out of a very long output", () => Effect.gen(function* () {
    const sent: OutputChunk[] = [];
    const finished = yield* runCommand("head -c 17000000 /dev/zero", (chunks) => Effect.sync(() => sent.push(...chunks)));
    sent.push(...finished.chunks);
    const output = (stream: string) => Buffer.concat(sent.filter((chunk) => chunk.stream === stream).map((chunk) => new Uint8Array(chunk.data)));
    expect(output("stdout").byteLength).toBe(16 * 1024 * 1024);
    expect(output("stderr").toString()).toContain("[222784 bytes of output left out]");
    expect(sent.map((chunk) => chunk.seq)).toEqual(sent.map((_, index) => index));
  }), 30_000);
});
