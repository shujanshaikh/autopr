import { describe, expect, it } from "vite-plus/test";

import { hashAgentPersistenceToken } from "@autopr/backend/convex/lib/agentPersistence";

import { type LlmProxyPorts, type LlmUsage, proxyLlmRequest, usageReader } from "./llm-proxy-server";

const TOKEN = "ab".repeat(32);

const sse = (...events: object[]) => events.map((event) => `event: x\ndata: ${JSON.stringify(event)}\n\n`).join("");

function chunked(text: string, size: number) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
      controller.close();
    },
  });
}

async function proxy(options: {
  upstream?: (url: string, init: RequestInit) => Response;
  leased?: boolean;
  keys?: Partial<Record<"anthropic" | "openai", string>>;
} = {}) {
  const calls: Array<{ url: string; init: RequestInit; headers: Headers }> = [];
  const recorded: Array<{ tokenHash: string; usage: LlmUsage }> = [];
  const leaseLookups: string[] = [];
  const keys = options.keys ?? { anthropic: "sk-ant-real", openai: "sk-real" };
  const ports: LlmProxyPorts = {
    lease: async (tokenHash) => {
      leaseLookups.push(tokenHash);
      return options.leased === false ? null : { authorId: "user-1" };
    },
    key: async (authorId, provider) => authorId === "user-1" ? keys[provider] : undefined,
    record: async (tokenHash, usage) => void recorded.push({ tokenHash, usage }),
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init, headers: new Headers(init.headers) });
      return (options.upstream ?? (() => Response.json({ ok: true })))(url, init);
    }) as typeof fetch,
  };
  return { ports, calls, recorded, leaseLookups, tokenHash: await hashAgentPersistenceToken(TOKEN) };
}

const messages = (headers: Record<string, string> = { "x-api-key": TOKEN }, body = '{"model":"claude","stream":true}') =>
  new Request("https://autopr.test/api/llm/anthropic/v1/messages?beta=true", { method: "POST", headers, body });

describe("proxyLlmRequest", () => {
  it("swaps the machine's token for the owner's Anthropic key and sends on only the harness's own headers", async () => {
    const { ports, calls, leaseLookups, tokenHash } = await proxy();

    const response = await proxyLlmRequest(messages({
      "x-api-key": TOKEN,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "tools-2024",
      "content-type": "application/json",
      "x-stainless-lang": "js",
      cookie: "session=1",
      "x-vercel-oidc-token": "platform-secret",
      "x-forwarded-for": "10.0.0.1",
    }), "anthropic/v1/messages", ports);

    expect(response.status).toBe(200);
    expect(leaseLookups).toEqual([tokenHash]);
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(Object.fromEntries(calls[0]!.headers)).toEqual({
      "x-api-key": "sk-ant-real",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "tools-2024",
      "content-type": "application/json",
      "x-stainless-lang": "js",
    });
    expect(new TextDecoder().decode(calls[0]!.init.body as ArrayBuffer)).toBe('{"model":"claude","stream":true}');
  });

  it("sends Codex's bearer token on as the owner's OpenAI key", async () => {
    const { ports, calls } = await proxy();

    await proxyLlmRequest(new Request("https://autopr.test/api/llm/openai/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, originator: "codex_exec", session_id: "s1" },
      body: "{}",
    }), "openai/v1/responses", ports);
    await proxyLlmRequest(new Request("https://autopr.test/api/llm/openai/v1/models?client_version=1", {
      headers: { authorization: `Bearer ${TOKEN}` },
    }), "openai/v1/models", ports);

    expect(calls.map((call) => call.url)).toEqual(["https://api.openai.com/v1/responses", "https://api.openai.com/v1/models?client_version=1"]);
    expect(Object.fromEntries(calls[0]!.headers)).toMatchObject({ authorization: "Bearer sk-real", originator: "codex_exec", session_id: "s1" });
    expect(calls[1]!.init.body).toBeUndefined();
  });

  it("refuses a token with no live lease, without reading a key or calling the provider", async () => {
    const { ports, calls } = await proxy({ leased: false });

    const response = await proxyLlmRequest(messages(), "anthropic/v1/messages", ports);

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ type: "error", error: { type: "authentication_error" } });
    expect(calls).toEqual([]);
  });

  it("refuses a request with no machine token, a real provider key, or a path the harness does not need", async () => {
    const { ports, calls, leaseLookups } = await proxy();

    const none = await proxyLlmRequest(messages({}), "anthropic/v1/messages", ports);
    const realKey = await proxyLlmRequest(messages({ "x-api-key": "sk-ant-api03-someone-elses" }), "anthropic/v1/messages", ports);
    const files = await proxyLlmRequest(new Request("https://autopr.test/api/llm/openai/v1/files", {
      headers: { authorization: `Bearer ${TOKEN}` },
    }), "openai/v1/files", ports);
    const unknown = await proxyLlmRequest(messages(), "gemini/v1/messages", ports);
    const batches = await proxyLlmRequest(messages(), "anthropic/v1/messages/batches", ports);
    const stored = await proxyLlmRequest(new Request("https://autopr.test/api/llm/openai/v1/responses/resp_1", {
      headers: { authorization: `Bearer ${TOKEN}` },
    }), "openai/v1/responses/resp_1", ports);

    expect([none.status, realKey.status, files.status, unknown.status, batches.status, stored.status]).toEqual([401, 401, 404, 404, 404, 404]);
    expect(await files.json()).toMatchObject({ error: { type: "not_found_error" } });
    expect(leaseLookups).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("tells the harness which key is missing when the owner has not saved one", async () => {
    const { ports, calls } = await proxy({ keys: { openai: "sk-real" } });

    const response = await proxyLlmRequest(messages(), "anthropic/v1/messages", ports);

    expect(response.status).toBe(401);
    expect((await response.json() as { error: { message: string } }).error.message).toContain("Anthropic API key");
    expect(calls).toEqual([]);
  });

  it("streams the provider's reply through unchanged and records the tokens it reports", async () => {
    const reply = sse(
      { type: "message_start", message: { usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 1 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: 'the word "usage" in prose' } },
      { type: "message_delta", usage: { output_tokens: 42 } },
      { type: "message_stop" },
    );
    const { ports, recorded, tokenHash } = await proxy({
      upstream: () => new Response(chunked(reply, 7), {
        headers: { "content-type": "text/event-stream", "content-encoding": "gzip", "request-id": "req_1", "set-cookie": "a=b" },
      }),
    });

    const response = await proxyLlmRequest(messages(), "anthropic/v1/messages", ports);

    expect(await response.text()).toBe(reply);
    expect(response.headers.get("request-id")).toBe("req_1");
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(recorded).toEqual([{ tokenHash, usage: { inputTokens: 115, outputTokens: 42 } }]);
  });

  it("records usage from a Codex stream and from a reply that is not streamed", async () => {
    const stream = await proxy({
      upstream: () => new Response(chunked(sse(
        { type: "response.created", response: { usage: null } },
        { type: "response.completed", response: { usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 800 }, output_tokens: 30 } } },
      ), 11), { headers: { "content-type": "text/event-stream" } }),
    });
    const whole = await proxy({ upstream: () => Response.json({ content: [], usage: { input_tokens: 3, output_tokens: 4 } }) });
    const request = () => new Request("https://autopr.test/api/llm/openai/v1/responses", {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{}",
    });

    const compacted = await proxy({ upstream: () => Response.json({ object: "response.compaction", output: [], usage: { input_tokens: 5000, output_tokens: 200 } }) });

    await (await proxyLlmRequest(request(), "openai/v1/responses", stream.ports)).text();
    await (await proxyLlmRequest(messages(), "anthropic/v1/messages", whole.ports)).text();
    await (await proxyLlmRequest(request(), "openai/v1/responses/compact", compacted.ports)).text();

    expect(stream.recorded.map((entry) => entry.usage)).toEqual([{ inputTokens: 900, outputTokens: 30 }]);
    expect(whole.recorded.map((entry) => entry.usage)).toEqual([{ inputTokens: 3, outputTokens: 4 }]);
    expect(compacted.recorded.map((entry) => entry.usage)).toEqual([{ inputTokens: 5000, outputTokens: 200 }]);
  });

  it("passes a provider error through and records nothing for it, for token counting, or when recording fails", async () => {
    const failed = await proxy({ upstream: () => Response.json({ type: "error", error: { type: "overloaded_error" }, usage: { input_tokens: 9 } }, { status: 529 }) });
    const counting = await proxy({ upstream: () => Response.json({ input_tokens: 77, usage: { input_tokens: 77 } }) });
    const broken = await proxy({ upstream: () => Response.json({ usage: { input_tokens: 1, output_tokens: 1 } }) });
    broken.ports = { ...broken.ports, record: () => Promise.reject(new Error("convex is down")) };

    const error = await proxyLlmRequest(messages(), "anthropic/v1/messages", failed.ports);
    const counted = await proxyLlmRequest(messages(), "anthropic/v1/messages/count_tokens", counting.ports);
    const unrecorded = await proxyLlmRequest(messages(), "anthropic/v1/messages", broken.ports);

    expect(error.status).toBe(529);
    expect(await error.json()).toMatchObject({ error: { type: "overloaded_error" } });
    expect(await counted.json()).toMatchObject({ input_tokens: 77 });
    expect(await unrecorded.json()).toMatchObject({ usage: { input_tokens: 1 } });
    expect(failed.recorded).toEqual([]);
    expect(counting.recorded).toEqual([]);
  });

  it("records what was used so far when the harness hangs up mid-stream", async () => {
    const { ports, recorded } = await proxy({
      upstream: () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse({ type: "message_start", message: { usage: { input_tokens: 50, output_tokens: 1 } } })));
        },
      }), { headers: { "content-type": "text/event-stream" } }),
    });

    const response = await proxyLlmRequest(messages(), "anthropic/v1/messages", ports);
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();

    expect(recorded.map((entry) => entry.usage)).toEqual([{ inputTokens: 50, outputTokens: 1 }]);
  });

  it("answers 502 when the provider cannot be reached", async () => {
    const { ports } = await proxy({ upstream: () => { throw new Error("ECONNRESET"); } });

    expect((await proxyLlmRequest(messages(), "anthropic/v1/messages", ports)).status).toBe(502);
  });
});

describe("usageReader", () => {
  it("reads usage from an event split across chunks at any byte", () => {
    const text = sse({ type: "message_start", message: { usage: { input_tokens: 7, output_tokens: 0 } } }, { type: "message_delta", usage: { output_tokens: 9 } });
    for (let size = 1; size < 40; size += 1) {
      const reader = usageReader(true);
      const bytes = new TextEncoder().encode(text);
      for (let at = 0; at < bytes.length; at += size) reader.push(bytes.slice(at, at + size));
      expect(reader.end()).toEqual({ inputTokens: 7, outputTokens: 9 });
    }
  });

  it("reports nothing when the provider reported no usage", () => {
    const reader = usageReader(true);
    reader.push(new TextEncoder().encode(sse({ type: "ping" })));
    expect(reader.end()).toBeUndefined();
  });
});
