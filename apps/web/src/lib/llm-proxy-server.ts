import "@tanstack/react-start/server-only";

import { hashAgentPersistenceToken } from "@autopr/backend/convex/lib/agentPersistence";

export type LlmProvider = "anthropic" | "openai";

export interface LlmUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface LlmProxyPorts {
  readonly lease: (tokenHash: string) => Promise<{ authorId: string } | null>;
  readonly key: (authorId: string, provider: LlmProvider) => Promise<string | undefined>;
  readonly record: (tokenHash: string, usage: LlmUsage) => Promise<void>;
  readonly fetch: typeof fetch;
}

const UPSTREAMS: Record<LlmProvider, {
  origin: string;
  label: string;
  routes: readonly string[];
  metered: readonly string[];
  auth: (key: string) => Record<string, string>;
}> = {
  anthropic: {
    origin: "https://api.anthropic.com",
    label: "Anthropic",
    routes: ["POST v1/messages", "POST v1/messages/count_tokens", "GET v1/models"],
    metered: ["v1/messages"],
    auth: (key) => ({ "x-api-key": key }),
  },
  openai: {
    origin: "https://api.openai.com",
    label: "OpenAI",
    routes: ["POST v1/responses", "POST v1/responses/compact", "GET v1/models"],
    metered: ["v1/responses", "v1/responses/compact"],
    auth: (key) => ({ authorization: `Bearer ${key}` }),
  },
};

const FORWARDED_HEADERS = new Set([
  "accept",
  "content-encoding",
  "content-type",
  "conversation_id",
  "idempotency-key",
  "originator",
  "session_id",
  "user-agent",
  "version",
  "x-app",
  "x-client-request-id",
]);
const FORWARDED_PREFIXES = ["anthropic-", "openai-", "x-stainless-", "x-codex-", "x-openai-", "x-claude-"];
const DROPPED_RESPONSE_HEADERS = ["connection", "content-encoding", "content-length", "keep-alive", "set-cookie", "transfer-encoding"];

const isProvider = (value: string): value is LlmProvider => value === "anthropic" || value === "openai";

const forwarded = (name: string) => FORWARDED_HEADERS.has(name) || FORWARDED_PREFIXES.some((prefix) => name.startsWith(prefix));

function refusal(provider: LlmProvider | undefined, status: number, message: string) {
  const type = status === 401 ? "authentication_error" : status === 404 ? "not_found_error" : "api_error";
  return Response.json(
    provider === "openai" ? { error: { message, type, code: null } } : { type: "error", error: { type, message } },
    { status },
  );
}

function machineToken(headers: Headers) {
  const token = headers.get("x-api-key")?.trim() || /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1]?.trim();
  return token && /^[0-9a-f]{64}$/.test(token) ? token : undefined;
}

const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function usageReader(eventStream: boolean) {
  const decoder = new TextDecoder();
  let pending = "";
  let usage: LlmUsage | undefined;

  const apply = (text: string) => {
    let event: Record<string, unknown> | undefined;
    try {
      event = record(JSON.parse(text));
    } catch {
      return;
    }
    const reported = record(event?.usage) ?? record(record(event?.message)?.usage) ?? record(record(event?.response)?.usage);
    if (!reported) return;
    usage = {
      inputTokens: typeof reported.input_tokens === "number"
        ? reported.input_tokens + count(reported.cache_creation_input_tokens) + count(reported.cache_read_input_tokens)
        : usage?.inputTokens ?? 0,
      outputTokens: typeof reported.output_tokens === "number" ? reported.output_tokens : usage?.outputTokens ?? 0,
    };
  };

  const line = (text: string) => {
    if (text.startsWith("data:") && text.includes('"usage"')) apply(text.slice(5));
  };

  return {
    push(chunk: Uint8Array) {
      pending += decoder.decode(chunk, { stream: true });
      if (!eventStream) return;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      lines.forEach(line);
    },
    end(): LlmUsage | undefined {
      pending += decoder.decode();
      if (eventStream) line(pending);
      else apply(pending);
      pending = "";
      return usage;
    },
  };
}

function metered(body: ReadableStream<Uint8Array>, eventStream: boolean, report: (usage: LlmUsage) => Promise<void>) {
  const reader = body.getReader();
  const usage = usageReader(eventStream);
  let reported = false;
  const finish = async () => {
    if (reported) return;
    reported = true;
    const total = usage.end();
    if (total) await report(total).catch(() => undefined);
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          await finish();
          controller.close();
          return;
        }
        usage.push(value);
        controller.enqueue(value);
      } catch (error) {
        await finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
      await finish();
    },
  });
}

export async function proxyLlmRequest(request: Request, route: string, ports: LlmProxyPorts): Promise<Response> {
  const [providerName = "", ...rest] = route.split("/").filter(Boolean);
  const path = rest.join("/");
  if (!isProvider(providerName)) return refusal(undefined, 404, "Autopr's model proxy does not serve this path.");
  const provider = providerName;
  const upstream = UPSTREAMS[provider];
  if (!upstream.routes.includes(`${request.method} ${path}`)) {
    return refusal(provider, 404, "Autopr's model proxy does not serve this path.");
  }

  const token = machineToken(request.headers);
  if (!token) return refusal(provider, 401, "This request carries no Autopr machine token.");
  const tokenHash = await hashAgentPersistenceToken(token);
  const lease = await ports.lease(tokenHash);
  if (!lease) {
    return refusal(provider, 401, "This machine's Autopr model lease is not active. Models answer only while one of the thread's turns is running.");
  }
  const key = await ports.key(lease.authorId, provider);
  if (!key) return refusal(provider, 401, `Add an ${upstream.label} API key in Autopr's Settings to use this model.`);

  const headers = new Headers();
  request.headers.forEach((value, name) => {
    if (forwarded(name.toLowerCase())) headers.set(name, value);
  });
  for (const [name, value] of Object.entries(upstream.auth(key))) headers.set(name, value);
  const response = await ports.fetch(`${upstream.origin}/${path}${new URL(request.url).search}`, {
    method: request.method,
    headers,
    body: request.method === "POST" ? await request.arrayBuffer() : undefined,
    signal: request.signal,
    redirect: "manual",
  }).catch(() => undefined);
  if (!response) return refusal(provider, 502, `Autopr's model proxy could not reach ${upstream.label}.`);

  const responseHeaders = new Headers(response.headers);
  for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name);
  const body = response.body && response.ok && upstream.metered.includes(path)
    ? metered(
        response.body,
        (response.headers.get("content-type") ?? "").includes("text/event-stream"),
        (usage) => ports.record(tokenHash, usage),
      )
    : response.body;
  return new Response(body, { status: response.status, statusText: response.statusText, headers: responseHeaders });
}
