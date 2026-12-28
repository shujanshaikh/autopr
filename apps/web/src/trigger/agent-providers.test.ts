import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { it } from "@effect/vitest";
import { getFunctionName } from "convex/server";
import { Effect, Layer } from "effect";
import { HttpServerRequest } from "effect/http";
import { DEFAULT_CLIENT_ID } from "@opencoredev/loginwithchatgpt-core";
import type { UIMessageChunk } from "ai";
import { afterAll, beforeAll, describe, expect, onTestFinished, vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@trigger.dev/sdk", () => ({
  task: <T>(definition: T) => definition,
  tasks: { trigger: async () => ({ id: "run-next" }) },
  runs: { cancel: async () => undefined },
  idempotencyKeys: { create: async (parts: string[]) => parts.join(":") },
  streams: { define: () => ({}) },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("#/lib/pilot-trigger", () => ({ triggerPilotWake: async () => undefined }));
vi.mock("#/lib/sandbox-github-signin-server", async () => {
  const { Effect } = await import("effect");
  return {
    githubTurnContext: () => "GitHub: not connected.",
    holdGithubLogin: () => Effect.succeed(undefined),
    signInSandboxToGithub: () => Effect.succeed(undefined),
    signOutSandboxFromGithub: () => Effect.void,
  };
});

vi.mock("#/lib/model-price-server", async (importOriginal) => {
  const { Effect } = await import("effect");
  return {
    ...await importOriginal<typeof import("#/lib/model-price-server")>(),
    modelListing: () => Effect.succeed({ price: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 }, inputLimit: 1_000_000 }),
  };
});

vi.mock("#/lib/harness-catalog-server", async () => {
  const { Effect } = await import("effect");
  const { parseModelCatalog } = await import("@autopr/backend/convex/lib/agentModels");
  return {
    modelCatalog: Effect.succeed(parseModelCatalog({
      "claude-code": {
        default: "sonnet",
        utility: "haiku",
        models: [
          { id: "sonnet", sdkId: "claude-sonnet-5", label: "Sonnet", credentialIds: ["anthropic-api-key"] },
          { id: "haiku", sdkId: "claude-haiku-4-5-20251001", label: "Haiku", credentialIds: ["anthropic-api-key"] },
        ],
      },
    })),
  };
});

import { Sandboxes, type SandboxSession } from "@autopr/agent/sandbox";
import { hostSession } from "@autopr/agent/testing";

import { ConvexServer } from "#/lib/convex-server";
import { saveHarnessKey, updateChatGPT } from "#/lib/harness-keys-server";
import { generateHarnessText } from "#/lib/harness-text-server";
import type { AgentTaskPayload } from "#/lib/trigger-agent-contract";
import { fakeWorkOSLayer, resetFakeVault } from "#/lib/workos-vault-store.fake";
import { AgentConvex, AgentConvexError } from "#/trigger/convex";
import { AgentUIStream } from "#/trigger/streams";

import { settleAgentRun, streamAgentTurn } from "./agent";

interface Seen { path: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }
const seen: Seen[] = [];
const scripts: { anthropic: unknown[][]; openai: unknown[][] } = { anthropic: [], openai: [] };

const sse = (events: unknown[]) => events.map((event) =>
  `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

const anthropicTool = (id: string, name: string, input: unknown) => [
  { type: "message_start", message: { id: `msg_${id}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1, cache_creation_input_tokens: 900, cache_read_input_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 30 } },
  { type: "message_stop" },
];
const anthropicText = (text: string) => [
  { type: "message_start", message: { id: "msg_text", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 60, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 940 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 12 } },
  { type: "message_stop" },
];

const openaiResponse = (extra: Record<string, unknown> = {}) => ({
  id: "resp_1", object: "response", created_at: 1_700_000_000, model: "gpt-5.6-terra", status: "in_progress", output: [], ...extra,
});
const openaiUsage = { input_tokens: 500, input_tokens_details: { cached_tokens: 100 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 520 };
const openaiTool = (id: string, name: string, input: unknown) => {
  const item = { type: "function_call", id: `fc_${id}`, call_id: id, name, arguments: JSON.stringify(input), status: "completed" };
  return [
    { type: "response.created", response: openaiResponse() },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments },
    { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: openaiResponse({ status: "completed", output: [item], usage: openaiUsage }) },
  ];
};
const openaiPatch = (id: string, operation: Record<string, unknown>) => {
  const item = { type: "apply_patch_call", id: `apc_${id}`, call_id: id, status: "completed", operation };
  return [
    { type: "response.created", response: openaiResponse() },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", operation: { ...operation, diff: "" } } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: openaiResponse({ status: "completed", output: [item], usage: openaiUsage }) },
  ];
};
const openaiText = (text: string) => {
  const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return [
    { type: "response.created", response: openaiResponse() },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: openaiResponse({ status: "completed", output: [item], usage: openaiUsage }) },
  ];
};

const readBody = (request: IncomingMessage) => new Promise<string>((resolve) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  request.on("end", () => {
    const raw = Buffer.concat(chunks);
    resolve(request.headers["content-encoding"] === "gzip" ? gunzipSync(raw).toString("utf8") : raw.toString("utf8"));
  });
});

const server = createServer((request, response) => {
  void readBody(request).then((body) => {
    const path = request.url ?? "";
    seen.push({ path, headers: request.headers, body: JSON.parse(body || "{}") as Record<string, unknown> });
    const sent = seen.at(-1)!.body;
    if (path.includes("/messages") && sent.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: "msg_title", type: "message", role: "assistant", model: sent.model, stop_reason: "end_turn", stop_sequence: null,
        content: [{ type: "text", text: '{"title":"Fix sum"}' }], usage: { input_tokens: 20, output_tokens: 8 },
      }));
      return;
    }
    const script = path.includes("/messages") ? scripts.anthropic.shift() : scripts.openai.shift();
    if (!script) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(sse(script));
  });
});

const sh = (cwd: string, command: string) => spawnSync("bash", ["-c", command], { cwd, encoding: "utf8" }).stdout;

function repository() {
  const root = mkdtempSync(join(tmpdir(), "autopr-turn-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "widget");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), "Run `node --test` before you finish.\n");
  writeFileSync(join(repo, "src/sum.js"), "export const sum = (a, b) => a - b;\n");
  writeFileSync(join(repo, "src/sum.test.js"), "import assert from 'node:assert';\nimport { test } from 'node:test';\nimport { sum } from './sum.js';\ntest('adds', () => assert.equal(sum(2, 3), 5));\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ type: "module" }));
  sh(repo, "git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm init");
  return repo;
}

function services(session: SandboxSession, rows: unknown[]) {
  const convexCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const sent: UIMessageChunk[] = [];
  const layer = Layer.mergeAll(
    Layer.succeed(AgentConvex, AgentConvex.of({
      action: (ref, args) => {
        const name = getFunctionName(ref);
        convexCalls.push({ name, args });
        if (name === "drive:agentMount") return Effect.fail(new AgentConvexError({ message: "no Drive in this test" })) as never;
        if (name === "messages:patchAssistantFromAgent") return Effect.succeed({ status: "saved", pieces: [], flushed: 0 }) as never;
        if (name === "threads:markRunFinishedFromAgent" || name === "threads:recordAgentRunIssueFromAgent") return Effect.succeed({ autopilot: null, wake: [] }) as never;
        return Effect.succeed(name === "messages:listThreadFromAgent" ? { threadId: "thread-1", title: "Widget", older: false, messages: rows } : null) as never;
      },
    })),
    Layer.succeed(AgentUIStream, AgentUIStream.of({
      append: (chunk) => Effect.sync(() => void sent.push(chunk)),
      pipe: (stream) => Effect.promise(async () => {
        for await (const chunk of stream) sent.push(chunk);
      }),
    })),
    Layer.mock(Sandboxes)({ session: () => Effect.succeed(session) }),
    fakeWorkOSLayer,
  );
  return { layer, sent, convexCalls };
}

const payload = (repo: string, model: AgentTaskPayload["options"]["model"]): AgentTaskPayload => ({
  options: {
    projectId: "project-1", threadId: "thread-1", userMessageId: "user-1", assistantMessageId: "assistant-1",
    persistenceToken: "grant", sandboxCacheKey: "cache", sandboxId: "host-1", sandboxWorkDir: repo, canStartSubagents: true,
    userId: "owner", startedAt: 1_000, repository: "acme/widget", repoBranch: "autopr/fix-sum", repoBaseBranch: "main", model,
  },
  prompt: { text: "sum() subtracts. Fix it and run the tests.", files: [] },
});

const rows = [
  { messageId: "user-1", role: "user", parts: [{ type: "text", text: "sum() subtracts. Fix it and run the tests." }] },
  { messageId: "assistant-1", role: "assistant", parts: [] },
];

let baseUrl = "";
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/v1`;
  const request = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input).replace("https://api.openai.com/v1", baseUrl));
    if (url.origin !== new URL(baseUrl).origin) throw new Error("Expected the local provider server");
    return request(input instanceof Request ? input : url, init);
  });
  vi.stubEnv("ANTHROPIC_BASE_URL", baseUrl);
  vi.stubEnv("AUTOPR_ANTHROPIC_GZIP", "true");
  vi.stubEnv("OPENAI_BASE_URL", undefined);
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  server.close();
});

const cacheMarks = (body: Record<string, unknown>) => JSON.stringify(body).split('"cache_control":').length - 1;

const fix = { path: "src/sum.js", edits: [{ oldText: "a - b", newText: "a + b" }] };

const earlierTurn = (n: number, steps = 1) => [
  { messageId: `user-old-${n}`, role: "user", parts: [{ type: "text", text: `Question ${n}` }] },
  { messageId: `assistant-old-${n}`, role: "assistant", parts: [
    ...Array.from({ length: steps }, (_, index) => [
      { type: "step-start" },
      { type: "tool-bash", toolCallId: `call_${n}_${index}`, state: "output-available", input: { command: "ls" }, output: { ok: true, text: `listing ${n} ${index}` } },
    ]).flat(),
    { type: "step-start" },
    { type: "text", text: `Answer ${n}` },
  ] },
];
const BREAKPOINT = "prompt_cache_breakpoint";
const markedQuestion = (text: string) => ({ role: "user", content: [{ type: "input_text", text, [BREAKPOINT]: { mode: "explicit" } }] });
const withoutBreakpoints = (value: unknown) => JSON.parse(JSON.stringify(value, (key, field: unknown) => key === BREAKPOINT ? undefined : field)) as unknown[];

describe("a turn against each provider's API", () => {
  it.live("calls Anthropic with the vault key, and its tools change a real checkout", () => Effect.gen(function* () {
    resetFakeVault();
    seen.length = 0;
    const repo = repository();
    const session = yield* Effect.promise(() => hostSession(repo));
    yield* saveHarnessKey("owner", "anthropic", "sk-ant-test-key-0001").pipe(Effect.provide(fakeWorkOSLayer));
    scripts.anthropic = [
      anthropicTool("toolu_1", "read", { path: "src/sum.js" }),
      anthropicTool("toolu_2", "edit", fix),
      anthropicTool("toolu_3", "bash", { command: "node --test 2>&1 | tail -8; git status --short" }),
      anthropicText("Fixed sum() in src/sum.js; node --test passes."),
    ];
    const run = services(session, rows);
    const turn = payload(repo, { provider: "anthropic", modelId: "claude-opus-5-5", reasoningEffort: "high" });

    yield* settleAgentRun(turn.options, { runId: "run-1", attempt: 1 }, streamAgentTurn(turn, "run-1")).pipe(Effect.provide(run.layer));

    expect(readFileSync(join(repo, "src/sum.js"), "utf8")).toBe("export const sum = (a, b) => a + b;\n");
    expect(sh(repo, "git status --short")).toContain("M src/sum.js");
    expect(seen).toHaveLength(4);
    expect(seen.every((request) => request.path === "/v1/messages" && request.headers["x-api-key"] === "sk-ant-test-key-0001")).toBe(true);
    expect(seen.every((request) => request.headers["content-encoding"] === "gzip")).toBe(true);
    const first = seen[0]!.body;
    expect(first).toMatchObject({
      model: "claude-opus-5-5",
      stream: true,
      cache_control: { type: "ephemeral" },
      thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
      output_config: { effort: "high" },
      fallbacks: "default",
    });
    expect(first).not.toHaveProperty("context_management");
    expect((first.system as Array<{ cache_control?: unknown }>).at(-1)?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    for (const beta of ["thinking-binding-controls-2026-08-01", "server-side-fallback-2026-07-01"]) {
      expect(seen[0]!.headers["anthropic-beta"]).toContain(beta);
    }
    expect(JSON.stringify(first.system)).toContain("Do not stop while you still owe work the user asked for");
    expect(seen.map((request) => JSON.stringify(request.body.system))).toEqual(Array.from({ length: 4 }, () => JSON.stringify(first.system)));
    expect(seen.map((request) => JSON.stringify(request.body.tools))).toEqual(Array.from({ length: 4 }, () => JSON.stringify(first.tools)));
    expect(JSON.stringify(seen[3]!.body.messages).startsWith(JSON.stringify(seen[2]!.body.messages).slice(0, -1))).toBe(true);
    expect(JSON.stringify(first.system)).toContain("You are Autopr, a coding agent");
    expect(JSON.stringify(first.messages)).toContain("Run `node --test` before you finish.");
    expect((first.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(expect.arrayContaining(["bash", "read", "write", "edit", "thread_read", "subagent_draft"]));
    expect(JSON.stringify(seen[3]!.body.messages)).toContain("pass 1");
    expect(JSON.stringify(seen[3]!.body.messages)).toContain("M src/sum.js");

    const saved = run.convexCalls.filter((call) => call.name === "messages:patchAssistantFromAgent").at(-1)?.args;
    expect(((saved?.parts ?? []) as Array<{ type: string }>).map((part) => part.type)).toEqual([
      "step-start", "tool-read", "step-start", "tool-edit", "step-start", "tool-bash", "step-start", "text",
    ]);
    expect(saved?.metadata).toMatchObject({ usage: { inputTokens: 3_820, outputTokens: 102, cachedInputTokens: 940, cacheWriteTokens: 2_700, cost: { total: expect.closeTo(0.016448, 8) } } });
    expect(run.convexCalls.at(-1)).toMatchObject({ name: "threads:markRunFinishedFromAgent", args: { outcome: "succeeded" } });
    expect(JSON.stringify(run.convexCalls)).not.toContain("sk-ant-test-key-0001");
    expect(JSON.stringify(run.sent)).not.toContain("sk-ant-test-key-0001");
    expect(run.sent.map((chunk) => chunk.type)).not.toContain("custom");
    expect(sh(repo, "env | grep -c ANTHROPIC_API_KEY || true").trim()).toBe("0");

  }), 60_000);

  it.live("asks Claude for a summary with the turn's thinking and effort, and without writing a cache nothing reads", () => Effect.gen(function* () {
    resetFakeVault();
    seen.length = 0;
    const repo = repository();
    const session = yield* Effect.promise(() => hostSession(repo));
    yield* saveHarnessKey("owner", "anthropic", "sk-ant-test-key-0007").pipe(Effect.provide(fakeWorkOSLayer));
    const history = Array.from({ length: 12 }, (_, index) => [
      { messageId: `user-old-${index}`, role: "user", parts: [{ type: "text", text: `Read log ${index}. ${"x".repeat(80_000)}` }] },
      { messageId: `assistant-old-${index}`, role: "assistant", parts: [{ type: "step-start" }, { type: "text", text: "Read it." }] },
    ]).flat();
    scripts.anthropic = [anthropicText("## Goal\nFix sum()."), anthropicText("Done.")];
    const turn = payload(repo, { provider: "anthropic", modelId: "claude-opus-5-5", reasoningEffort: "high" });

    yield* streamAgentTurn(turn, "run-1").pipe(Effect.provide(services(session, [...history, ...rows]).layer));

    expect(seen).toHaveLength(2);
    const [summary, reply] = seen.map((request) => request.body);
    const options = {
      thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
      output_config: { effort: "high" },
      fallbacks: "default",
    };
    expect(JSON.stringify(summary!.system)).toContain("You are a context summarization assistant");
    expect(summary).toMatchObject(options);
    expect(JSON.stringify(summary)).not.toContain("cache_control");
    expect(JSON.stringify(reply!.messages)).toContain("Fix sum().");
    expect(reply).toMatchObject({ ...options, cache_control: { type: "ephemeral" } });
    expect(cacheMarks(reply!)).toBeLessThanOrEqual(4);
    expect((reply!.system as Array<{ cache_control?: unknown }>).at(-1)?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  }), 60_000);

  it.live("calls OpenAI's Responses API without stored items", () => Effect.gen(function* () {
    resetFakeVault();
    seen.length = 0;
    const repo = repository();
    const session = yield* Effect.promise(() => hostSession(repo));
    yield* saveHarnessKey("owner", "openai", "sk-test-openai-0002").pipe(Effect.provide(fakeWorkOSLayer));
    scripts.openai = [
      openaiPatch("call_1", { type: "update_file", path: "src/sum.js", diff: "@@\n-export const sum = (a, b) => a - b;\n+export const sum = (a, b) => a + b;" }),
      openaiTool("call_2", "bash", { command: "node --test 2>&1 | tail -8" }),
      openaiText("Fixed sum(); the test passes."),
    ];
    const run = services(session, rows);
    const turn = payload(repo, { provider: "openai", modelId: "gpt-5.6-terra", reasoningEffort: "low" });

    yield* settleAgentRun(turn.options, { runId: "run-1", attempt: 1 }, streamAgentTurn(turn, "run-1")).pipe(Effect.provide(run.layer));

    expect(readFileSync(join(repo, "src/sum.js"), "utf8")).toBe("export const sum = (a, b) => a + b;\n");
    expect(seen).toHaveLength(3);
    expect(seen.every((request) => request.path === "/v1/responses" && request.headers.authorization === "Bearer sk-test-openai-0002")).toBe(true);
    expect(seen.every((request) => request.headers["content-encoding"] === undefined)).toBe(true);
    expect(seen[0]!.body).toMatchObject({
      model: "gpt-5.6-terra",
      store: false,
      stream: true,
      reasoning: { effort: "low" },
      prompt_cache_key: "thread-1",
      include: ["reasoning.encrypted_content"],
    });
    const offered = (seen[0]!.body.tools as Array<{ type: string; name?: string }>).map((tool) => tool.name ?? tool.type);
    expect(offered).toEqual(expect.arrayContaining(["apply_patch", "bash", "read"]));
    expect(offered).not.toContain("edit");
    expect(offered).not.toContain("write");
    expect(JSON.stringify(seen[0]!.body.input)).toContain("Persist until you have completed the task");
    expect(JSON.stringify(seen[0]!.body.input)).toContain("Use apply_patch to create, update and delete files");
    expect(seen[1]!.body.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "apply_patch_call", call_id: "call_1" }),
      { type: "apply_patch_call_output", call_id: "call_1", status: "completed", output: "Updated src/sum.js." },
    ]));
    expect(JSON.stringify(seen[2]!.body.input)).toContain("function_call_output");
    expect(JSON.stringify(seen[2]!.body.input)).not.toContain("item_reference");
    expect(JSON.stringify(seen[2]!.body.input)).toContain("pass 1");
    const saved = run.convexCalls.filter((call) => call.name === "messages:patchAssistantFromAgent").at(-1)?.args;
    expect(saved?.metadata).toMatchObject({ usage: { inputTokens: 1_500, outputTokens: 60, cachedInputTokens: 300 } });
    expect(run.convexCalls.at(-1)).toMatchObject({ name: "threads:markRunFinishedFromAgent", args: { outcome: "succeeded" } });

  }), 60_000);

  for (const mode of ["website", "device"]) {
    it.live(`streams tools on the ${mode} ChatGPT plan even with a saved OpenAI key`, () => Effect.gen(function* () {
      resetFakeVault();
      seen.length = 0;
      const repo = repository();
      const session = yield* Effect.promise(() => hostSession(repo));
      yield* saveHarnessKey("owner", "openai", "sk-saved-0002").pipe(Effect.provide(fakeWorkOSLayer));
      yield* updateChatGPT("owner", () => Effect.succeed({
        id: "plan", subject: "subject",
        ...(mode === "device" ? { clientId: DEFAULT_CLIENT_ID, codexAccountId: "workspace" } : { clientId: "oaiapp_test" }),
        accessToken: "plan-token", refreshToken: "refresh-token", expiresAt: Date.now() + 3600000,
      })).pipe(Effect.provide(fakeWorkOSLayer));
      const request = globalThis.fetch;
      vi.stubEnv("CHATGPT_CLIENT_ID", "oaiapp_test");
      vi.stubEnv("CHATGPT_REDIRECT_URI", "https://app.test/api/harness/chatgpt");
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
        expect(init.redirect).toBe("error");
        if (mode === "device") {
          const target = new URL(url);
          expect(target.origin + target.pathname).toBe("https://chatgpt.com/backend-api/codex/responses");
          expect(target.searchParams.has("client_version")).toBe(true);
          expect(new Headers(init.headers).get("chatgpt-account-id")).toBe("workspace");
        } else {
          expect(String(url)).toBe("https://api.openai.com/v1/responses");
        }
        return request(baseUrl + "/responses", init);
      });
      try {
        scripts.openai = [openaiTool("call_1", "bash", { command: "echo plan-run" }), openaiText("Done.")];
        const run = services(session, [...earlierTurn(1), ...earlierTurn(2), ...rows]);
        const turn = payload(repo, { provider: "openai", modelId: "gpt-5.6-terra", chatGPTSessionId: "plan" });
        yield* streamAgentTurn(turn, "run-1").pipe(Effect.provide(run.layer));
        expect(seen).toHaveLength(2);
        for (const { headers, body } of seen) {
          expect(JSON.stringify(body.input)).toContain("Question 2");
          expect(JSON.stringify(body)).not.toContain(BREAKPOINT);
          expect(headers.authorization).toBe("Bearer plan-token");
          expect(body).toMatchObject({ stream: true, store: false, tools: [{ type: "namespace", name: "autopr" }] });
          expect(body.input).toContainEqual(expect.objectContaining({ role: "developer" }));
        }
        expect(seen[1]!.body.input).toContainEqual(expect.objectContaining({ type: "function_call", namespace: "autopr", name: "bash" }));
        expect(JSON.stringify(seen[1]!.body.input)).toContain("plan-run");
        expect(JSON.stringify([run.sent, run.convexCalls])).not.toContain("plan-token");
      } finally {
        vi.stubGlobal("fetch", request);
      }
    }), 60_000);
  }

  it.live("starts the next turn from everything the last one did, up to a cache breakpoint", () => Effect.gen(function* () {
    resetFakeVault();
    seen.length = 0;
    const repo = repository();
    const session = yield* Effect.promise(() => hostSession(repo));
    yield* saveHarnessKey("owner", "anthropic", "sk-ant-test-key-0005").pipe(Effect.provide(fakeWorkOSLayer));
    const turn = payload(repo, { provider: "anthropic", modelId: "claude-opus-5-5" });
    const history = [
      { messageId: "user-0", role: "user", parts: [{ type: "text", text: "Where is sum() defined?" }] },
      { messageId: "assistant-0", role: "assistant", parts: [
        { type: "step-start" },
        { type: "tool-bash", toolCallId: "toolu_0", state: "output-available", input: { command: "git grep -n sum" }, output: { ok: true, text: "src/sum.js:1:export const sum" } },
        { type: "step-start" },
        { type: "text", text: "In src/sum.js." },
      ] },
    ];
    scripts.anthropic = [anthropicText("Done.")];

    yield* streamAgentTurn(turn, "run-1").pipe(Effect.provide(services(session, [...history, ...rows]).layer));

    const messages = seen[0]!.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(messages[0]!.content.map((part) => part.text)).toEqual([expect.stringContaining("<autopr_workspace>"), "Where is sum() defined?"]);
    expect(messages[1]!.content).toEqual([{ type: "tool_use", id: "toolu_0", name: "bash", input: { command: "git grep -n sum" } }]);
    expect(messages[2]!.content).toEqual([expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_0", content: expect.stringContaining("src/sum.js:1") })]);
    expect(messages[3]!.content).toEqual([{ type: "text", text: "In src/sum.js.", cache_control: { type: "ephemeral" } }]);
    expect(messages[4]!.content).toEqual([expect.objectContaining({ text: expect.stringMatching(/<autopr_context>[^]*Today is [^]*sum\(\) subtracts/) })]);
  }), 60_000);

  for (const [name, partial] of [
    ["a new turn", []],
    ["a resumed turn", [
      { type: "step-start" },
      { type: "tool-bash", toolCallId: "toolu_p", state: "output-available", input: { command: "ls" }, output: { ok: true, text: "src" } },
    ]],
  ] as const) {
    it.live(`marks four places at most in every request of ${name} that follows a long one`, () => Effect.gen(function* () {
      resetFakeVault();
      seen.length = 0;
      const repo = repository();
      const session = yield* Effect.promise(() => hostSession(repo));
      yield* saveHarnessKey("owner", "anthropic", "sk-ant-test-key-0008").pipe(Effect.provide(fakeWorkOSLayer));
      const turn = payload(repo, { provider: "anthropic", modelId: "claude-opus-5-5" });
      const longTurn = Array.from({ length: 12 }, (_, index) => [
        { type: "step-start" },
        { type: "tool-bash", toolCallId: `toolu_${index}`, state: "output-available", input: { command: "ls" }, output: { ok: true, text: `listing ${index}` } },
      ]).flat();
      const history = [
        { messageId: "user-a", role: "user", parts: [{ type: "text", text: "Where is sum() defined?" }] },
        { messageId: "assistant-a", role: "assistant", parts: [{ type: "step-start" }, { type: "text", text: "In src/sum.js." }] },
        { messageId: "user-b", role: "user", parts: [{ type: "text", text: "Look around." }] },
        { messageId: "assistant-b", role: "assistant", parts: longTurn },
      ];
      scripts.anthropic = [anthropicTool("toolu_n1", "bash", { command: "ls" }), anthropicTool("toolu_n2", "bash", { command: "ls" }), anthropicText("Done.")];

      yield* streamAgentTurn(turn, "run-1").pipe(Effect.provide(services(session, [...history, rows[0], { ...rows[1], parts: partial }]).layer));

      expect(seen).toHaveLength(3);
      for (const { body } of seen) {
        expect(body.cache_control).toEqual({ type: "ephemeral" });
        expect(cacheMarks(body)).toBe(4);
        const blocks = (body.messages as Array<{ content: Array<Record<string, unknown>> }>).flatMap((message) => message.content);
        expect(blocks.filter((block) => block.cache_control)).toEqual([
          { type: "text", text: "In src/sum.js.", cache_control: { type: "ephemeral" } },
          expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_11", cache_control: { type: "ephemeral" } }),
        ]);
      }
    }), 60_000);
  }

  it.live("replays an earlier patch to OpenAI without ids of items it did not store", () => Effect.gen(function* () {
    resetFakeVault();
    seen.length = 0;
    const repo = repository();
    const session = yield* Effect.promise(() => hostSession(repo));
    yield* saveHarnessKey("owner", "openai", "sk-test-openai-0006").pipe(Effect.provide(fakeWorkOSLayer));
    const operation = { type: "update_file", path: "src/sum.js", diff: "@@\n-a\n+b" };
    const history = [
      { messageId: "user-0", role: "user", parts: [{ type: "text", text: "Rename a." }] },
      { messageId: "assistant-0", role: "assistant", parts: [
        { type: "step-start" },
        { type: "tool-apply_patch", toolCallId: "call_0", state: "output-available", input: { callId: "call_0", operation }, callProviderMetadata: { openai: { itemId: "apc_0" } }, output: { status: "completed", output: "Updated src/sum.js." } },
        { type: "step-start" },
        { type: "text", text: "Renamed.", providerMetadata: { openai: { itemId: "msg_0" } } },
      ] },
    ];
    scripts.openai = [openaiText("Done.")];

    const turn = payload(repo, { provider: "openai", modelId: "gpt-5.6-terra" });
    yield* streamAgentTurn(turn, "run-1").pipe(Effect.provide(services(session, [...history, ...rows]).layer));

    expect(seen[0]!.body.input).toEqual(expect.arrayContaining([
      { type: "apply_patch_call", call_id: "call_0", status: "completed", operation },
      { type: "apply_patch_call_output", call_id: "call_0", status: "completed", output: "Updated src/sum.js." },
      { role: "assistant", content: "Renamed." },
    ]));
  }), 60_000);

  it.live("lets the next turn read OpenAI's cache up to the question before last, also after 22 steps", () => Effect.gen(function* () {
    resetFakeVault();
    seen.length = 0;
    const repo = repository();
    const session = yield* Effect.promise(() => hostSession(repo));
    yield* saveHarnessKey("owner", "openai", "sk-test-openai-0008").pipe(Effect.provide(fakeWorkOSLayer));
    const turn = payload(repo, { provider: "openai", modelId: "gpt-5.6-terra" });
    const before = [...earlierTurn(1), ...earlierTurn(2)];
    scripts.openai = [openaiTool("call_now", "bash", { command: "ls" }), openaiText("Done."), openaiText("Done.")];

    yield* streamAgentTurn(turn, "run-1").pipe(Effect.provide(services(session, [...before, ...rows]).layer));
    yield* streamAgentTurn(turn, "run-2").pipe(Effect.provide(services(session, [...before, ...earlierTurn(3, 22), ...rows]).layer));

    expect(seen).toHaveLength(3);
    const [first, second, next] = seen.map((request) => request.body.input as Array<Record<string, unknown>>);
    const marked = (input: unknown[] | undefined) => input?.filter((item) => JSON.stringify(item).includes(BREAKPOINT));
    expect(marked(first)).toEqual([markedQuestion("Question 1"), markedQuestion("Question 2")]);
    expect(marked(second)).toEqual(marked(first));
    expect(marked(next)).toEqual([markedQuestion("Question 2"), markedQuestion("Question 3")]);
    expect(JSON.stringify(first!.at(-1))).toContain("sum() subtracts");
    const history = withoutBreakpoints(first).slice(0, -1);
    expect(withoutBreakpoints(second).slice(0, history.length)).toEqual(history);
    expect(withoutBreakpoints(next).slice(0, history.length)).toEqual(history);
  }), 60_000);

  it.live("sends GPT-5.5 no cache breakpoint, which it would refuse", () => Effect.gen(function* () {
    resetFakeVault();
    seen.length = 0;
    const repo = repository();
    const session = yield* Effect.promise(() => hostSession(repo));
    yield* saveHarnessKey("owner", "openai", "sk-test-openai-0009").pipe(Effect.provide(fakeWorkOSLayer));
    scripts.openai = [openaiText("Done.")];

    const turn = payload(repo, { provider: "openai", modelId: "gpt-5.5" });
    yield* streamAgentTurn(turn, "run-1").pipe(Effect.provide(services(session, [...earlierTurn(1), ...earlierTurn(2), ...rows]).layer));

    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0]!.body.input)).toContain("Question 2");
    expect(JSON.stringify(seen[0]!.body)).not.toContain(BREAKPOINT);
  }), 60_000);

  it.live("asks GPT for a summary without a cache breakpoint, and marks only the questions it kept", () => Effect.gen(function* () {
    resetFakeVault();
    seen.length = 0;
    const repo = repository();
    const session = yield* Effect.promise(() => hostSession(repo));
    yield* saveHarnessKey("owner", "openai", "sk-test-openai-0010").pipe(Effect.provide(fakeWorkOSLayer));
    const long = Array.from({ length: 12 }, (_, index) => [
      { messageId: `user-long-${index}`, role: "user", parts: [{ type: "text", text: `Read log ${index}. ${"x".repeat(80_000)}` }] },
      { messageId: `assistant-long-${index}`, role: "assistant", parts: [{ type: "step-start" }, { type: "text", text: "Read it." }] },
    ]).flat();
    scripts.openai = [openaiText("## Goal\nFix sum()."), openaiText("Done.")];

    const turn = payload(repo, { provider: "openai", modelId: "gpt-5.6-terra" });
    yield* streamAgentTurn(turn, "run-1").pipe(Effect.provide(services(session, [...long, ...earlierTurn(1), ...rows]).layer));

    expect(seen).toHaveLength(2);
    const [summary, reply] = seen.map((request) => request.body);
    expect(JSON.stringify(summary)).toContain("You are a context summarization assistant");
    expect(JSON.stringify(summary)).not.toContain(BREAKPOINT);
    expect(JSON.stringify(reply!.input)).toContain("Fix sum().");
    expect((reply!.input as unknown[]).filter((item) => JSON.stringify(item).includes(BREAKPOINT))).toEqual([markedQuestion("Question 1")]);
  }), 60_000);

  it.live("ends the turn on a rejected key with the provider's message as the run issue", () => Effect.gen(function* () {
    resetFakeVault();
    seen.length = 0;
    const repo = repository();
    const session = yield* Effect.promise(() => hostSession(repo));
    yield* saveHarnessKey("owner", "anthropic", "sk-ant-revoked-0003").pipe(Effect.provide(fakeWorkOSLayer));
    scripts.anthropic = [];
    const run = services(session, rows);
    const turn = payload(repo, { provider: "anthropic", modelId: "claude-opus-5-5" });

    yield* settleAgentRun(turn.options, { runId: "run-1", attempt: 1 }, streamAgentTurn(turn, "run-1")).pipe(Effect.provide(run.layer));

    const issue = run.convexCalls.find((call) => call.name === "threads:recordAgentRunIssueFromAgent")?.args.issue;
    expect(issue).toMatchObject({ runId: "run-1", message: "invalid x-api-key" });
    expect(run.sent.map((chunk) => chunk.type)).not.toContain("error");
  }), 60_000);

  it.live("writes titles and commit messages with the provider's utility model, without a machine", () => Effect.gen(function* () {
    resetFakeVault();
    seen.length = 0;
    yield* saveHarnessKey("owner", "anthropic", "sk-ant-test-key-0004").pipe(Effect.provide(fakeWorkOSLayer));
    const convex = { query: () => Effect.succeed({ threadId: "thread-1", authorId: "owner", agentProvider: "anthropic" }) };

    const text = yield* generateHarnessText({ threadId: "thread-1", prompt: "Write a title for: fix sum" }).pipe(
      Effect.provide(Layer.succeed(ConvexServer, convex as unknown as ConvexServer["Service"])),
      Effect.provide(fakeWorkOSLayer),
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("https://autopr.test"))),
    );

    expect(text).toBe('{"title":"Fix sum"}');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers["x-api-key"]).toBe("sk-ant-test-key-0004");
    expect(seen[0]!.headers["content-encoding"]).toBeUndefined();
    expect(seen[0]!.body).toMatchObject({ model: "claude-haiku-4-5-20251001" });
    expect(seen[0]!.body).not.toHaveProperty("thinking");
    expect(JSON.stringify(seen[0]!.body)).not.toContain("cache_control");
    expect(JSON.stringify(seen[0]!.body.messages)).toContain("Write a title for: fix sum");
  }), 60_000);
});
