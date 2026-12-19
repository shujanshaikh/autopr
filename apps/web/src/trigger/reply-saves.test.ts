import { it } from "@effect/vitest";
import type { AssistantSaveResult } from "@autopr/shared/assistant-pieces";
import type { UIMessage } from "ai";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";

import { replySaves, type ReplySlice } from "./reply-saves";

type Parts = UIMessage["parts"];

const text = (value: string) => ({ type: "text", text: value, state: "done" }) as Parts[number];

function server(answers: Array<AssistantSaveResult | "fail">) {
  const sent: ReplySlice[] = [];
  const send = (slice: ReplySlice) => Effect.suspend(() => {
    sent.push({ pieces: slice.pieces, parts: [...slice.parts] });
    const answer = answers.shift() ?? { status: "saved", pieces: slice.pieces, flushed: 0 };
    return answer === "fail" ? Effect.fail("network down") : Effect.succeed(answer);
  });
  return { sent, send, texts: () => sent.map((slice) => [slice.pieces, slice.parts.map((part) => (part as { text: string }).text)]) };
}

describe("replySaves", () => {
  it.effect("sends only the parts after the pieces the server already stored", () => Effect.gen(function* () {
    const save = replySaves();
    const convex = server([
      { status: "saved", pieces: ["p1"], flushed: 2 },
      { status: "saved", pieces: ["p1", "p2"], flushed: 1 },
    ]);

    yield* save([text("a"), text("b"), text("c")], convex.send);
    yield* save([text("a"), text("b"), text("c"), text("d")], convex.send);
    yield* save([text("a"), text("b"), text("c"), text("d")], convex.send);

    expect(convex.texts()).toEqual([[[], ["a", "b", "c"]], [["p1"], ["c", "d"]], [["p1", "p2"], ["d"]]]);
  }));

  it.effect("sends the whole reply again after a save fails, since it may have been stored", () => Effect.gen(function* () {
    const save = replySaves();
    const convex = server([{ status: "saved", pieces: ["p1"], flushed: 1 }, "fail"]);

    yield* save([text("a"), text("b")], convex.send);
    yield* Effect.flip(save([text("a"), text("b"), text("c")], convex.send));
    yield* save([text("a"), text("b"), text("c")], convex.send);

    expect(convex.texts()).toEqual([[[], ["a", "b"]], [["p1"], ["b", "c"]], [[], ["a", "b", "c"]]]);
  }));

  it.effect("sends the whole reply at once when the server's pieces no longer match", () => Effect.gen(function* () {
    const save = replySaves();
    const convex = server([{ status: "saved", pieces: ["p1"], flushed: 1 }, { status: "conflict" }]);

    yield* save([text("a"), text("b")], convex.send);
    const result = yield* save([text("a"), text("b")], convex.send);

    expect(result.status).toBe("saved");
    expect(convex.texts()).toEqual([[[], ["a", "b"]], [["p1"], ["b"]], [[], ["a", "b"]]]);
  }));

  it.effect("sends the whole reply when a stored part changed", () => Effect.gen(function* () {
    const save = replySaves();
    const convex = server([{ status: "saved", pieces: ["p1"], flushed: 1 }]);

    yield* save([text("a"), text("b")], convex.send);
    yield* save([text("A"), text("b")], convex.send);

    expect(convex.texts()).toEqual([[[], ["a", "b"]], [[], ["A", "b"]]]);
  }));

  it.effect("resends a tool result that changed in place during a save", () => Effect.gen(function* () {
    const save = replySaves();
    const convex = server([{ status: "saved", pieces: ["p1"], flushed: 1 }]);
    const output = { text: "first" };
    const parts: Parts = [{ type: "tool-read", toolCallId: "read", state: "output-available", input: {}, output }];

    yield* save(parts, (slice) => Effect.gen(function* () {
      yield* Effect.yieldNow;
      output.text = "updated";
      return yield* convex.send(slice);
    }));
    yield* save(parts, convex.send);

    expect(convex.sent).toMatchObject([
      { pieces: [], parts: [{ output: { text: "first" } }] },
      { pieces: [], parts: [{ output: { text: "updated" } }] },
    ]);
  }));

  it.effect("reuses a piece when a restored tool result omits an undefined field", () => Effect.gen(function* () {
    const save = replySaves();
    const convex = server([{ status: "saved", pieces: ["p1"], flushed: 1 }]);
    const tool = { type: "tool-read", toolCallId: "read", state: "output-available", input: {} } as const;

    yield* save([{ ...tool, output: { text: "a", detail: undefined } }], convex.send);
    yield* save([{ ...tool, output: { text: "a" } }, text("b")], convex.send);

    expect(convex.sent[1]).toEqual({ pieces: ["p1"], parts: [text("b")] });
  }));
});
