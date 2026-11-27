import { it } from "@effect/vitest";
import { wrapLanguageModel, type ModelMessage } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { Effect, Logger } from "effect";
import { describe, expect } from "vite-plus/test";

import {
  makeAgentContextCompactor,
  makeContextOverflowRecoveryMiddleware,
  emergencyCompactProviderPrompt,
  estimateModelMessagesTokens,
  isContextOverflowError,
} from "./agent-context-compaction";

const finishChunk = {
  type: "finish" as const,
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
};

/** A model that answers every checkpoint request with `summary`, or fails it. */
function summaryModel(summary: string | Error) {
  return new MockLanguageModelV3({
    doStream: async () => {
      if (summary instanceof Error) throw summary;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            { type: "text-start" as const, id: "0" },
            { type: "text-delta" as const, id: "0", delta: summary },
            { type: "text-end" as const, id: "0" },
            finishChunk,
          ],
        }),
      };
    },
  });
}

/** Collects warning logs, so tests can see the fallbacks the code reports. */
function captureWarnings() {
  const warnings: unknown[] = [];
  const layer = Logger.layer([Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  })]);
  return { warnings, layer };
}

const stepInput = (model: MockLanguageModelV3, stepMessages: ModelMessage[], stepNumber = 0) => ({
  messages: stepMessages,
  initialMessages: stepMessages,
  responseMessages: [],
  model,
  steps: [],
  stepNumber,
  instructions: undefined,
  initialInstructions: undefined,
  toolsContext: {},
  runtimeContext: {},
});

describe("agent context compaction", () => {
  it.effect("creates a checkpoint and retains a coherent recent tail before the hard limit", () => Effect.gen(function* () {
    const messages: ModelMessage[] = [
      { role: "user", content: `Initial request\n${"a".repeat(70_000)}` },
      { role: "assistant", content: `Earlier progress\n${"b".repeat(50_000)}` },
      { role: "user", content: "Continue the implementation and run the focused tests." },
    ];
    const model = summaryModel("## Goal\nFinish the implementation.\n\n## Next Steps\nRun tests.");
    const prepareStep = yield* makeAgentContextCompactor({ contextWindow: 32_000 });

    const result = yield* Effect.promise(async () => prepareStep(stepInput(model, messages)));

    expect(result?.messages?.[0]).toMatchObject({ role: "user" });
    expect(String(result?.messages?.[0]?.content)).toContain("<context-checkpoint>");
    expect(result?.messages?.at(-1)).toEqual(messages.at(-1));
    expect(JSON.stringify(result?.messages)).not.toContain("a".repeat(10_000));
    const summaryCalls = model.doStreamCalls.length;
    expect(summaryCalls).toBeGreaterThan(0);
    expect(estimateModelMessagesTokens(result?.messages ?? [])).toBeLessThan(
      estimateModelMessagesTokens(messages),
    );

    const nextMessages: ModelMessage[] = [
      ...messages,
      { role: "assistant", content: "I will run the tests now." },
    ];
    const nextResult = yield* Effect.promise(async () => prepareStep(stepInput(model, nextMessages, 1)));

    expect(String(nextResult?.messages?.[0]?.content)).toContain("Finish the implementation");
    expect(nextResult?.messages?.at(-1)).toEqual(nextMessages.at(-1));
    expect(model.doStreamCalls).toHaveLength(summaryCalls);
  }));
  it.effect("keeps pinned setup context verbatim when it compacts history", () => Effect.gen(function* () {
    const setup: ModelMessage = { role: "user", content: "<environment>\nSandbox ID: sandbox-1\n</environment>" };
    const messages: ModelMessage[] = [
      setup,
      { role: "user", content: `Initial request\n${"a".repeat(70_000)}` },
      { role: "assistant", content: `Earlier progress\n${"b".repeat(50_000)}` },
      { role: "user", content: "Continue the implementation." },
    ];
    const model = summaryModel("## Goal\nFinish the implementation.");
    const prepareStep = yield* makeAgentContextCompactor({ contextWindow: 32_000, pinnedLeadingMessages: 1 });

    const result = yield* Effect.promise(async () => prepareStep(stepInput(model, messages)));
    expect(result?.messages?.[0]).toEqual(setup);
    expect(String(result?.messages?.[1]?.content)).toContain("<context-checkpoint>");
    expect(JSON.stringify(model.doStreamCalls)).not.toContain("Sandbox ID: sandbox-1");

    const nextMessages: ModelMessage[] = [...messages, { role: "assistant", content: "Running tests." }];
    const nextResult = yield* Effect.promise(async () => prepareStep(stepInput(model, nextMessages, 1)));
    expect(nextResult?.messages?.[0]).toEqual(setup);
    expect(nextResult?.messages?.at(-1)).toEqual(nextMessages.at(-1));
  }));
  it.effect("compacts the full history instead of an override AI SDK carried forward", () => Effect.gen(function* () {
    const messages: ModelMessage[] = [
      { role: "user", content: `Initial request\n${"a".repeat(70_000)}` },
      { role: "assistant", content: `Earlier progress\n${"b".repeat(50_000)}` },
    ];
    const response: ModelMessage = { role: "assistant", content: "Running the focused tests." };
    const model = summaryModel("## Goal\nFinish the implementation.");
    const prepareStep = yield* makeAgentContextCompactor({ contextWindow: 32_000 });

    const result = yield* Effect.promise(async () => prepareStep({
      ...stepInput(model, messages, 1),
      messages: [{ role: "user", content: "stale override from an earlier step" }],
      responseMessages: [response],
    }));

    expect(model.doStreamCalls.length).toBeGreaterThan(0);
    expect(JSON.stringify(result?.messages)).not.toContain("stale override");
    expect(result?.messages?.at(-1)).toEqual(response);
  }));
  it("keeps pinned setup context out of emergency compaction", () => {
    const setup = { role: "user" as const, content: [{ type: "text" as const, text: `<environment>${"e".repeat(20_000)}</environment>` }] };
    const prompt = [
      { role: "system" as const, content: "System instructions" },
      setup,
      { role: "user" as const, content: [{ type: "text" as const, text: "a".repeat(120_000) }] },
      { role: "user" as const, content: [{ type: "text" as const, text: "Latest request" }] },
    ];

    const compacted = emergencyCompactProviderPrompt(prompt, 2, 1);
    expect(compacted[0]).toEqual(prompt[0]);
    expect(compacted[1]).toEqual(setup);
    expect(JSON.stringify(compacted[2])).toContain("<context-overflow-recovery>");
    expect(compacted.at(-1)).toEqual(prompt.at(-1));
  });

  it("recognizes nested provider overflow errors", () => {
    expect(
      isContextOverflowError({
        error: {
          type: "invalid_request_error",
          code: "context_length_exceeded",
          message: "Your input exceeds the context window of this model.",
        },
      }),
    ).toBe(true);
    expect(isContextOverflowError(new Error("The provider is temporarily unavailable"))).toBe(false);
  });

  it.effect("falls back to a deterministic checkpoint when summarization fails", () => {
    const { warnings, layer } = captureWarnings();
    return Effect.gen(function* () {
      const model = summaryModel(new Error("summary model unavailable"));
      const prepareStep = yield* makeAgentContextCompactor({ contextWindow: 32_000 });
      const messages: ModelMessage[] = [
        { role: "user", content: `Preserve this request ${"x".repeat(110_000)}` },
        { role: "assistant", content: "Work completed so far" },
        { role: "user", content: "Continue" },
      ];

      const result = yield* Effect.promise(async () => prepareStep(stepInput(model, messages)));

      expect(JSON.stringify(result?.messages?.[0])).toContain("Recovery Note");
      expect(result?.messages?.at(-1)).toEqual(messages.at(-1));
      expect(warnings).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });
  it("preserves system instructions and the latest work during emergency compaction", () => {
    const prompt = [
      { role: "system" as const, content: "You are a coding agent." },
      { role: "user" as const, content: [{ type: "text" as const, text: "x".repeat(100_000) }] },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "Earlier work" }] },
      { role: "user" as const, content: [{ type: "text" as const, text: "Keep going" }] },
    ];

    const compacted = emergencyCompactProviderPrompt(prompt, 2);

    expect(compacted[0]).toEqual(prompt[0]);
    expect(compacted.some((message) =>
      message.role !== "system"
      && message.content.some((part) => part.type === "text" && part.text.includes("context-overflow-recovery")),
    )).toBe(true);
    expect(JSON.stringify(compacted)).toContain("Keep going");
    expect(JSON.stringify(compacted).length).toBeLessThan(JSON.stringify(prompt).length);
  });

  it.effect("retries the provider request after a context overflow", () => {
    const { warnings, layer } = captureWarnings();
    return Effect.gen(function* () {
    type ProviderModel = Parameters<typeof wrapLanguageModel>[0]["model"];
    const prompts: unknown[] = [];
    const model: ProviderModel = {
      specificationVersion: "v3",
      provider: "test-provider",
      modelId: "test-model",
      supportedUrls: {},
      async doGenerate() {
        throw new Error("not used");
      },
      async doStream(params) {
        prompts.push(params.prompt);
        if (prompts.length === 1) {
          throw {
            error: {
              code: "context_length_exceeded",
              message: "Your input exceeds the context window of this model.",
            },
          };
        }

        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({ type: "text-start", id: "text-1" });
              controller.enqueue({ type: "text-delta", id: "text-1", delta: "continued" });
              controller.enqueue({ type: "text-end", id: "text-1" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 1, text: 1, reasoning: 0 },
                },
              });
              controller.close();
            },
          }),
        };
      },
    };
    const wrapped = wrapLanguageModel({
      model,
      middleware: yield* makeContextOverflowRecoveryMiddleware(),
    });

    const chunks = yield* Effect.promise(async () => {
    const result = await wrapped.doStream({
      prompt: [
        { role: "system", content: "System instructions" },
        { role: "user", content: [{ type: "text", text: "large request" }] },
      ],
    });
    return Array.fromAsync(result.stream);
    });

    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1])).toContain("context-overflow-recovery");
    expect(chunks.some((chunk) => chunk.type === "text-delta" && chunk.delta === "continued")).toBe(true);
    expect(warnings).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("retries an overflow the stream reports before any output, and passes later errors through", () => {
    const { warnings, layer } = captureWarnings();
    const overflow = { type: "error" as const, error: { error: { code: "context_length_exceeded", message: "too long" } } };
    const textChunks = (text: string) => [
      { type: "text-start" as const, id: "t" },
      { type: "text-delta" as const, id: "t", delta: text },
      { type: "text-end" as const, id: "t" },
    ];
    const attempts = [
      [{ type: "stream-start" as const, warnings: [] }, overflow],
      [{ type: "stream-start" as const, warnings: [] }, ...textChunks("continued"), overflow, finishChunk],
    ];
    const model = new MockLanguageModelV3({
      doStream: async () => ({ stream: simulateReadableStream({ chunks: attempts[model.doStreamCalls.length - 1] }) }),
    });
    return Effect.gen(function* () {
      const wrapped = wrapLanguageModel({ model, middleware: yield* makeContextOverflowRecoveryMiddleware() });
      const chunks = yield* Effect.promise(async () =>
        Array.fromAsync((await wrapped.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }] })).stream));

      expect(model.doStreamCalls).toHaveLength(2);
      expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain("context-overflow-recovery");
      expect(chunks.map((chunk) => chunk.type)).toEqual([
        "stream-start", "text-start", "text-delta", "text-end", "error", "finish",
      ]);
      expect(warnings).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

});
