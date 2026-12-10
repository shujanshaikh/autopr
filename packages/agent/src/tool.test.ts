import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { describe, expect } from "vite-plus/test";

import { agentTool, modelTools } from "./tool";

const echo = agentTool(
  "echo",
  "Echo text.",
  Schema.Struct({ text: Schema.String, times: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))) }),
  ({ text, times }) => text === "boom" ? Effect.fail(new Error("It broke.")) : Effect.succeed(text.repeat(times)),
);

describe("agentTool", () => {
  it.effect("decodes the model's input, fills defaults, and fails on input the schema refuses", () => Effect.gen(function* () {
    expect(echo.inputSchema).toMatchObject({ type: "object", properties: { text: { type: "string" } } });
    expect(yield* echo.call({ text: "ab", times: 2 })).toBe("abab");
    expect(yield* echo.call({ text: "ab" })).toBe("ab");
    expect(yield* Effect.flip(echo.call({}))).toBeDefined();
  }));

  it("refuses an input schema that Anthropic or OpenAI would reject with the whole tool list", () => {
    const noop = () => Effect.succeed("");
    expect(() => agentTool("bare", "A string input.", Schema.String, noop)).toThrow("must be a Schema.Struct");
    expect(() => agentTool("count", "A number input.", Schema.Struct({ n: Schema.Number }), noop)).toThrow("use Schema.Finite");
  });

  it("becomes a model tool whose failures reach the model as the tool's error", async () => {
    const aborted = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const { echo: tool } = modelTools([echo], (effect, signal) => {
      signals.push(signal);
      return Effect.runPromise(effect);
    });
    const options = { toolCallId: "call-1", messages: [], abortSignal: aborted.signal, context: {} };
    expect(await tool?.execute?.({ text: "ab", times: 3 }, options)).toBe("ababab");
    await expect(tool?.execute?.({ text: "boom" }, options)).rejects.toThrow("It broke.");
    expect(signals).toEqual([aborted.signal, aborted.signal]);
  });
});
