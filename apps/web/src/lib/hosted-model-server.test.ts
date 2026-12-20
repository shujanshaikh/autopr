import { generateText, jsonSchema, streamText, tool, type ModelMessage } from "ai";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import type { AgentProvider, ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";

import { providerModel } from "./agent-model-server";
import { modelFamily } from "./hosted-model-server";
import type { ModelApi } from "./models-dev-server";

afterEach(() => vi.unstubAllGlobals());

const history: ModelMessage[] = [
  { role: "user", content: "Fix it" },
  { role: "assistant", content: [
    { type: "reasoning", text: "Read it first" },
    { type: "tool-call", toolCallId: "call-1", toolName: "read", input: { path: "a.ts" } },
  ] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "call-1", toolName: "read", output: { type: "text", value: "const a = 1" } }] },
];

const tools = { read: tool({ description: "Read a file", inputSchema: jsonSchema({ type: "object", properties: { path: { type: "string" } } }) }) };

async function requestOf(provider: AgentProvider, model: string, reasoningEffort?: ReasoningEffort, api?: ModelApi, details?: Record<string, string>) {
  const sent: { url: string; headers: Headers; redirect: RequestRedirect | undefined; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: input instanceof Request ? input.url : String(input),
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Response.json({ error: { message: "stop here" } }, { status: 400 });
  });
  const harness = providerModel({ provider, model, reasoningEffort, cacheKey: "thread-1", api, details }, "test-key");
  await streamText({
    model: harness.model,
    messages: history,
    tools,
    maxRetries: 0,
    onError: () => undefined,
    ...(harness.reasoning ? { reasoning: harness.reasoning } : {}),
    ...(harness.providerOptions ? { providerOptions: harness.providerOptions } : {}),
  }).consumeStream();
  expect(sent).toHaveLength(1);
  return { ...sent[0]!, harness };
}

const assistantOf = (body: Record<string, unknown>) =>
  (body.messages as Record<string, unknown>[]).find((message) => message.role === "assistant");

describe("modelFamily", () => {
  it("names the family behind any provider's model ID", () => {
    expect(["anthropic/claude-opus-5.5", "us.anthropic.claude-sonnet-5", "openai/gpt-6.1-sol", "gpt-6-luna", "google/gemini-4-neon", "openai/gpt-oss-120b", "z-ai/glm-5.4"].map(modelFamily))
      .toEqual(["claude", "claude", "gpt", "gpt", "gemini", undefined, undefined]);
  });
});

describe("OpenRouter", () => {
  it("sends the chosen effort, asks for token usage, and returns an open model's reasoning", async () => {
    const { url, headers, body, harness } = await requestOf("openrouter", "z-ai/glm-5.4", "max");
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "z-ai/glm-5.4", reasoning: { effort: "max" }, stream_options: { include_usage: true } });
    expect(body).not.toHaveProperty("cache_control");
    expect(assistantOf(body)).toMatchObject({
      reasoning_details: [{ type: "reasoning.text", text: "Read it first", format: "unknown" }],
      tool_calls: [{ id: "call-1" }],
    });
    expect(harness).toMatchObject({ family: undefined, replayReasoning: true });
  });

  it("turns on prompt caching for Claude and replays none of its reasoning", async () => {
    const { body, harness } = await requestOf("openrouter", "anthropic/claude-opus-5.5");
    expect(body).toMatchObject({ cache_control: { type: "ephemeral" } });
    expect(body).not.toHaveProperty("reasoning");
    expect(harness).toMatchObject({ family: "claude", replayReasoning: false });
  });
});

describe("Vercel AI Gateway", () => {
  it("names the model and effort, caches prompts, and returns an open model's reasoning", async () => {
    const { url, headers, body } = await requestOf("vercel", "zai/glm-5.4", "max");
    expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/language-model");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(headers.get("ai-language-model-id")).toBe("zai/glm-5.4");
    expect(body).toMatchObject({ reasoning: "max", providerOptions: { gateway: { caching: "auto", sessionId: "thread-1" } } });
    expect(JSON.stringify(body.prompt)).toContain("Read it first");
  });
});

describe("xAI", () => {
  it("asks xAI not to store the conversation and keeps a thread on one cache key", async () => {
    const { url, headers, body } = await requestOf("xai", "grok-4.7", "xhigh");
    expect(url).toBe("https://api.x.ai/v1/responses");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "grok-4.7", store: false, prompt_cache_key: "thread-1", reasoning: { effort: "xhigh" } });
  });
});

describe("Mistral", () => {
  it("returns earlier thinking only when the thread asks the model to think", async () => {
    const { url, headers, body, harness } = await requestOf("mistral", "mistral-large-4", "high");
    expect(url).toBe("https://api.mistral.ai/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "mistral-large-4", reasoning_effort: "high", prompt_cache_key: "thread-1" });
    expect(assistantOf(body)).toMatchObject({ content: [{ type: "thinking", thinking: [{ type: "text", text: "Read it first" }] }] });
    expect(harness.replayReasoning).toBe(true);
    expect((await requestOf("mistral", "ministral-14b-latest")).harness.replayReasoning).toBe(false);
  });
});

describe("DeepSeek", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("deepseek", "deepseek-v4-pro", "max");
    expect(url).toBe("https://api.deepseek.com/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "deepseek-v4-pro", reasoning_effort: "max", stream_options: { include_usage: true } });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("Moonshot AI", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("moonshotai", "kimi-k3.1-pro", "max");
    expect(url).toBe("https://api.moonshot.ai/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "kimi-k3.1-pro", reasoning_effort: "max", prompt_cache_key: "thread-1", stream_options: { include_usage: true } });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("Z.ai", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("zai", "glm-5.4", "max");
    expect(url).toBe("https://api.z.ai/api/paas/v4/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "glm-5.4", reasoning_effort: "max" });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("Alibaba Cloud", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("alibaba", "qwen4-max", "xhigh");
    expect(url).toBe("https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "qwen4-max", reasoning_effort: "xhigh", preserve_thinking: true, stream_options: { include_usage: true } });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("Meta", () => {
  it("asks Meta not to store the conversation and keeps a thread on one cache key", async () => {
    const { url, headers, body } = await requestOf("meta", "muse-wonder-1.0", "max");
    expect(url).toBe("https://api.meta.ai/v1/responses");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "muse-wonder-1.0", store: false, prompt_cache_key: "thread-1", reasoning: { effort: "max" } });
  });
});

describe("Groq", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("groq", "openai/gpt-oss-120b", "high");
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "openai/gpt-oss-120b", reasoning_effort: "high" });
    expect(assistantOf(body)).toMatchObject({ reasoning: "Read it first", tool_calls: [{ id: "call-1" }] });
  });

  it("turns reasoning off when the thread asks for none", async () => {
    expect((await requestOf("groq", "qwen/qwen3.8-27b", "none")).body).toMatchObject({ reasoning_effort: "none" });
  });
});

describe("Cerebras", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("cerebras", "gpt-oss-120b", "high");
    expect(url).toBe("https://api.cerebras.ai/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "gpt-oss-120b", reasoning_effort: "high", prompt_cache_key: "thread-1" });
    expect(assistantOf(body)).toMatchObject({ reasoning: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("Together AI", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("togetherai", "moonshotai/Kimi-K3.1-Pro", "max");
    expect(url).toBe("https://api.together.ai/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "moonshotai/Kimi-K3.1-Pro", reasoning_effort: "max", stream_options: { include_usage: true } });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });

  it("shows the host's own error text whichever shape it arrives in", async () => {
    const { model } = providerModel({ provider: "togetherai", model: "moonshotai/Kimi-K3.1-Pro" }, "test-key");
    for (const body of [{ error: { message: "Bad key" } }, { error: "Bad key" }, { message: "Bad key" }, { detail: "Bad key" }]) {
      vi.stubGlobal("fetch", async () => Response.json(body, { status: 401 }));
      await expect(generateText({ model, prompt: "hi", maxRetries: 0 })).rejects.toThrow("Bad key");
    }
  });
});

describe("MiniMax", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("minimax", "MiniMax-M4", "max");
    expect(url).toBe("https://api.minimax.io/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "MiniMax-M4", reasoning_effort: "max", stream_options: { include_usage: true } });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("Fireworks AI", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("fireworks-ai", "accounts/fireworks/models/kimi-k3p1-pro", "max");
    expect(url).toBe("https://api.fireworks.ai/inference/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "accounts/fireworks/models/kimi-k3p1-pro", reasoning_effort: "max" });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });

  it("sends US-only routers to the US address", async () => {
    expect((await requestOf("fireworks-ai", "accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot")).url)
      .toBe("https://us.api.fireworks.ai/inference/v1/chat/completions");
  });
});

describe("DeepInfra", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("deepinfra", "moonshotai/Kimi-K3.1-Pro", "max");
    expect(url).toBe("https://api.deepinfra.com/v1/openai/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "moonshotai/Kimi-K3.1-Pro", reasoning_effort: "max", stream_options: { include_usage: true } });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("Baseten", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("baseten", "zai-org/GLM-5.4", "max");
    expect(url).toBe("https://inference.baseten.co/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "zai-org/GLM-5.4", reasoning_effort: "max", stream_options: { include_usage: true } });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("NVIDIA", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("nvidia", "moonshotai/kimi-k3.1-pro", "max");
    expect(url).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "moonshotai/kimi-k3.1-pro", reasoning_effort: "max", stream_options: { include_usage: true } });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("Hugging Face", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("huggingface", "moonshotai/Kimi-K3.1-Pro", "max");
    expect(url).toBe("https://router.huggingface.co/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "moonshotai/Kimi-K3.1-Pro", reasoning_effort: "max", stream_options: { include_usage: true } });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("Ollama Cloud", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("ollama-cloud", "glm-5.4", "max");
    expect(url).toBe("https://ollama.com/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "glm-5.4", reasoning_effort: "max", stream_options: { include_usage: true } });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("LLM Gateway", () => {
  it("sends the chosen effort and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("llmgateway", "glm-5.3", "max");
    expect(url).toBe("https://api.llmgateway.io/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ model: "glm-5.3", reasoning_effort: "max" });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first", tool_calls: [{ id: "call-1" }] });
  });
});

describe("OpenCode Zen", () => {
  const session = (headers: Headers) => [headers.get("user-agent")?.split(" ")[0], headers.get("x-opencode-session")];

  it("sends each model to the API that serves it", async () => {
    const chat = await requestOf("opencode", "glm-5.3", "max", "chat");
    expect(chat.url).toBe("https://opencode.ai/inference/openai/v1/chat/completions");
    expect(chat.body).toMatchObject({ reasoning_effort: "max" });
    expect(session(chat.headers)).toEqual(["autopr", "thread-1"]);

    const claude = await requestOf("opencode", "claude-opus-5-5", "high", "anthropic");
    expect(claude.url).toBe("https://opencode.ai/inference/anthropic/v1/messages");
    expect(claude.headers.get("x-api-key")).toBe("test-key");
    expect(claude.body).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "high" } });
    expect(session(claude.headers)).toEqual(["autopr", "thread-1"]);

    const gemini = await requestOf("opencode", "gemini-4-argon", "high", "google");
    expect(gemini.url).toBe("https://opencode.ai/inference/google/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse");
    expect(gemini.headers.get("x-goog-api-key")).toBe("test-key");

    const gpt = await requestOf("opencode", "gpt-6.2-sol", "max", "responses");
    expect(gpt.url).toBe("https://opencode.ai/inference/openai/v1/responses");
    expect(gpt.body).toMatchObject({ store: false, prompt_cache_key: "thread-1", reasoning: { effort: "max" } });
  });

  it("keeps the effort and the room to answer for models the SDKs do not know", async () => {
    expect((await requestOf("opencode", "grok-4.7", "xhigh", "responses")).body).toMatchObject({ reasoning: { effort: "xhigh" } });
    expect((await requestOf("opencode", "qwen3.8-flash", undefined, "anthropic")).body).toMatchObject({ max_tokens: 32_000 });
  });
});

describe("OpenCode Go", () => {
  it("uses the plan's own address and names the app and session", async () => {
    const { url, headers } = await requestOf("opencode-go", "glm-5.4", "max", "chat");
    expect(url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    expect(headers.get("user-agent")).toContain("autopr");
    expect(headers.get("x-opencode-session")).toBe("thread-1");
    expect((await requestOf("opencode-go", "qwen4-max", "high", "anthropic")).url).toBe("https://opencode.ai/inference/go/anthropic/v1/messages");
  });
});

describe("Kimi Code", () => {
  it("says the request comes from Autopr and returns the model's reasoning", async () => {
    const { url, headers, body } = await requestOf("kimi-code", "k3.1-pro", "max");
    expect(url).toBe("https://api.kimi.ai/coding/v1/chat/completions");
    expect(headers.get("user-agent")).toContain("autopr");
    expect(body).toMatchObject({ model: "k3.1-pro", reasoning_effort: "max" });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first" });
  });
});

describe("Amazon Bedrock", () => {
  it("calls the saved region and caches Claude prompts", async () => {
    const { url, headers, body, harness } = await requestOf("amazon-bedrock", "global.anthropic.claude-opus-5-5", "high", undefined, { region: "eu-west-1" });
    expect(url).toBe("https://bedrock-runtime.eu-west-1.amazonaws.com/model/global.anthropic.claude-opus-5-5/converse-stream");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(body).toMatchObject({ additionalModelRequestFields: { output_config: { effort: "high" } } });
    expect(harness).toMatchObject({ family: "claude", historyOptions: { bedrock: { cachePoint: { type: "default" } } } });
  });
});

describe("Microsoft Azure", () => {
  it("calls the saved resource, with each model on the API that serves it", async () => {
    const resource = { resource: "my-resource" };
    const gpt = await requestOf("azure", "gpt-6.2-sol", "max", "responses", resource);
    expect(gpt.url).toBe("https://my-resource.openai.azure.com/openai/v1/responses");
    expect(gpt.headers.get("authorization")).toBe("Bearer test-key");
    expect((await requestOf("azure", "grok-4.7", "high", "chat", resource)).url).toBe("https://my-resource.openai.azure.com/openai/v1/chat/completions");
    const claude = await requestOf("azure", "claude-opus-5-5", "high", "anthropic", resource);
    expect(claude.url).toBe("https://my-resource.services.ai.azure.com/anthropic/v1/messages");
    expect(claude.headers.get("x-api-key")).toBe("test-key");
  });
});

describe("Cloudflare AI Gateway", () => {
  const account = "0123456789abcdef0123456789abcdef";
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1`;

  it("sends the token and gateway with every API", async () => {
    const chat = await requestOf("cloudflare-ai-gateway", "z-ai/glm-5.3", "max", "chat", { account });
    expect(chat.url).toBe(`${base}/chat/completions`);
    expect(chat.headers.get("cf-aig-gateway-id")).toBe("default");
    const gpt = await requestOf("cloudflare-ai-gateway", "openai/gpt-6.2-sol", "max", "responses", { account, gateway: "team" });
    expect(gpt.url).toBe(`${base}/responses`);
    expect(gpt.headers.get("cf-aig-gateway-id")).toBe("team");
    expect(gpt.body).toMatchObject({ model: "openai/gpt-6.2-sol", reasoning: { effort: "max" } });
    for (const { headers } of [chat, gpt]) expect(headers.get("authorization")).toBe("Bearer test-key");
  });

  it("thinks adaptively on Claude under Cloudflare's own model names", async () => {
    const { url, headers, body } = await requestOf("cloudflare-ai-gateway", "anthropic/claude-opus-5.5", "high", "anthropic", { account });
    expect(url).toBe(`${base}/messages`);
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(headers.has("x-api-key")).toBe(false);
    expect(body).toMatchObject({ model: "anthropic/claude-opus-5.5", max_tokens: 32_000, thinking: { type: "adaptive" }, output_config: { effort: "high" } });
  });
});

describe("Cloudflare Workers AI", () => {
  it("calls the saved account through its default gateway", async () => {
    const account = "0123456789abcdef0123456789abcdef";
    const { url, headers, body } = await requestOf("cloudflare-workers-ai", "@cf/zai-org/glm-5.3", "max", undefined, { account });
    expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/chat/completions`);
    expect(headers.get("cf-aig-gateway-id")).toBe("default");
    expect(body).toMatchObject({ model: "@cf/zai-org/glm-5.3", reasoning_effort: "max" });
    expect(assistantOf(body)).toMatchObject({ reasoning_content: "Read it first" });
  });
});

describe("Neon AI Gateway", () => {
  it("calls the saved host without following redirects", async () => {
    const details = { host: "https://branch.example.neon.tech/" };
    const claude = await requestOf("neon", "claude-opus-5-5", "high", "chat", details);
    expect(claude.url).toBe("https://branch.example.neon.tech/v1/chat/completions");
    const gpt = await requestOf("neon", "gpt-6-1-sol", "high", "responses", details);
    expect(gpt.url).toBe("https://branch.example.neon.tech/openai/v1/responses");
    expect([claude.redirect, gpt.redirect]).toEqual(["error", "error"]);
  });
});

describe("Custom endpoint", () => {
  it("calls the saved address without following redirects", async () => {
    const { url, headers, body, redirect } = await requestOf("custom", "my-model", undefined, undefined, { address: "https://llm.example.com/v1/" });
    expect(url).toBe("https://llm.example.com/v1/chat/completions");
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(redirect).toBe("error");
    expect(body).toMatchObject({ model: "my-model" });
  });
});
