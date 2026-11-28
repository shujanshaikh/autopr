import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { CodexClient, extractCodexModelSlugs, normalizeResponsesBody } from "../../src/core/codex.ts";
import { type ChatGPTConfigOptions, layerChatGPTConfig } from "../../src/core/config.ts";
import { bodyOf, createMockFetch, headersOf, httpClientLayer, jsonResponse } from "./helpers.ts";

const auth = { accessToken: Redacted.make("at"), accountId: "acct_1" };

const withCodex = <A, E>(
  fetch: typeof globalThis.fetch,
  f: (codex: CodexClient["Service"]) => Effect.Effect<A, E>,
  config: ChatGPTConfigOptions = {},
) =>
  CodexClient.use(f).pipe(
    Effect.provide(CodexClient.layer.pipe(Layer.provide([httpClientLayer(fetch), layerChatGPTConfig(config)]))),
  );

describe("normalizeResponsesBody", () => {
  it("adds all Codex stateless requirements", () => {
    const out = normalizeResponsesBody({ input: "hi", max_output_tokens: 100 });
    assert.isString(out["instructions"]);
    assert.strictEqual(out["store"], false);
    assert.deepStrictEqual(out["reasoning"], { effort: "medium", summary: "auto" });
    assert.deepStrictEqual(out["text"], { verbosity: "medium" });
    assert.include(out["include"] as string[], "reasoning.encrypted_content");
    assert.notProperty(out, "max_output_tokens");
  });

  it("keeps caller instructions and merges reasoning overrides", () => {
    const out = normalizeResponsesBody({ input: "hi", instructions: "keep", reasoning: { effort: "max" }, store: true });
    assert.strictEqual(out["instructions"], "keep");
    assert.deepStrictEqual(out["reasoning"], { effort: "max", summary: "auto" });
    assert.strictEqual(out["store"], false);
  });

  it("strips input ids and drops item_reference", () => {
    const out = normalizeResponsesBody({
      input: [
        { id: "msg_1", type: "message", role: "user", content: [] },
        { type: "item_reference", id: "ref_1" },
      ],
    });
    assert.deepStrictEqual(out["input"], [{ type: "message", role: "user", content: [] }]);
  });
});

describe("extractCodexModelSlugs", () => {
  it("supports known model-list wrappers", () => {
    assert.deepStrictEqual(
      extractCodexModelSlugs({
        models: [{ slug: "gpt-a" }, { id: "gpt-b" }, { slug: "gpt-a" }, { slug: "" }],
        data: [{ model: "gpt-c" }],
      }),
      ["gpt-a", "gpt-b", "gpt-c"],
    );
    assert.deepStrictEqual(extractCodexModelSlugs({ models: [], data: [{ model: "gpt-c" }] }), ["gpt-c"]);
    assert.deepStrictEqual(extractCodexModelSlugs([{ name: "gpt-d" }]), ["gpt-d"]);
    assert.deepStrictEqual(extractCodexModelSlugs({ models: ["gpt-5.5", "gpt-5.4"] }), ["gpt-5.5", "gpt-5.4"]);
    assert.deepStrictEqual(extractCodexModelSlugs("nope"), []);
  });

  it("ranks models by the server's priority and drops hidden ones", () => {
    assert.deepStrictEqual(
      extractCodexModelSlugs({
        models: [
          { slug: "gpt-reserve", priority: 4, visibility: "hide" },
          { slug: "gpt-6-sol", priority: 7, visibility: "list" },
          { slug: "gpt-unranked" },
          { slug: "gpt-6.2-sol", priority: 1, visibility: "list" },
          { slug: "gpt-6.1-terra", priority: 3, visibility: "list" },
        ],
      }),
      ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-unranked"],
    );
  });
});

describe("CodexClient", () => {
  it.effect("sends Responses with auth headers, client_version, and a normalized body", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => new Response("ok", { status: 200 }));
      yield* withCodex(fetch, (codex) =>
        codex.responses(auth, { model: "m", instructions: "sys", input: "hi", max_output_tokens: 5 }),
      );

      const call = fetch.calls[0];
      const headers = headersOf(call);
      assert.strictEqual(headers.get("authorization"), "Bearer at");
      assert.strictEqual(headers.get("chatgpt-account-id"), "acct_1");
      assert.strictEqual(headers.get("openai-beta"), "responses=experimental");
      assert.strictEqual(headers.get("originator"), "codex_cli_rs");
      assert.strictEqual(headers.get("accept"), "text/event-stream");
      assert.strictEqual(call?.url, "https://chatgpt.com/backend-api/codex/responses?client_version=0.172.0");

      const body = JSON.parse(yield* bodyOf(call));
      assert.strictEqual(body.instructions, "sys");
      assert.strictEqual(body.store, false);
      assert.notProperty(body, "max_output_tokens");
    }));

  it.effect("sends a configured client_version", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => new Response("ok"));
      yield* withCodex(fetch, (codex) => codex.responses(auth, { model: "m" }), { clientVersion: "9.9.9" });
      assert.include(fetch.calls[0]?.url, "client_version=9.9.9");
    }));

  it.live("bounds only the response headers, not a healthy streaming body", () =>
    Effect.gen(function* () {
      let signal: AbortSignal | null | undefined;
      const fetch = createMockFetch((_url, init) => {
        signal = init?.signal;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              setTimeout(() => {
                if (signal?.aborted) return controller.error(signal.reason);
                controller.enqueue(new TextEncoder().encode("stream complete"));
                controller.close();
              }, 40);
            },
          }),
        );
      });
      const text = yield* withCodex(
        fetch,
        (codex) => Effect.flatMap(codex.responses(auth, { model: "m" }), (response) => response.text),
        { requestTimeout: 10 },
      );
      assert.strictEqual(text, "stream complete");
      assert.isFalse(signal?.aborted);
    }));

  it.effect("fails with NetworkError and aborts while waiting for response headers", () =>
    Effect.gen(function* () {
      let signal: AbortSignal | undefined;
      const fetch = createMockFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            signal = init?.signal ?? undefined;
            signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
          }),
      );
      const fiber = yield* Effect.forkChild(
        Effect.flip(withCodex(fetch, (codex) => codex.responses(auth, { model: "m" }), { requestTimeout: 10 })),
      );
      yield* TestClock.adjust(10);
      const error = yield* Fiber.join(fiber);
      assert.strictEqual(error.reason._tag, "NetworkError");
      assert.isTrue(signal?.aborted);
    }));

  it.effect("lists account models with auth and client_version", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => jsonResponse({ models: [{ slug: "gpt-a" }, { slug: "gpt-b" }] }));
      const models = yield* withCodex(fetch, (codex) => codex.listModels(auth));
      assert.deepStrictEqual(models, ["gpt-a", "gpt-b"]);
      assert.include(fetch.calls[0]?.url, "/models?client_version=");
      assert.strictEqual(headersOf(fetch.calls[0]).get("authorization"), "Bearer at");
      assert.strictEqual(headersOf(fetch.calls[0]).get("chatgpt-account-id"), "acct_1");
    }));

  it.effect("reports a failed model list with its status and body", () =>
    Effect.gen(function* () {
      const fetch = createMockFetch(() => new Response("nope", { status: 403 }));
      const error = yield* Effect.flip(withCodex(fetch, (codex) => codex.listModels(auth)));
      assert(error.reason._tag === "ModelsRequestFailed");
      assert.strictEqual(error.status, 403);
      assert.strictEqual(error.reason.body, "nope");
    }));
});
