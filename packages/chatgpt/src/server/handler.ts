import { type ChatGPTConfig, resolveConfig } from "../core/config.ts";
import { DEFAULT_MODEL } from "../core/constants.ts";
import { type ReasoningEffort, createCodexFetch, listCodexModels } from "../core/codex-transport.ts";
import { ChatGPTAuthError } from "../core/errors.ts";
import { isRecord } from "../core/internal/is-record.ts";
import { randomToken } from "../core/pkce.ts";
import type { KeyValueStore } from "../core/store.ts";
import type { ChatGPTUser, LoginStatus } from "../core/types.ts";
import { readCookie, serializeCookie } from "./cookies.ts";
import { sign, unsign } from "./crypto.ts";
import { SessionManager, type StoredSession } from "./session.ts";
import { readTextBody } from "./request-body.ts";

const BASE_PATH = "/api/chatgpt";
const COOKIE_NAME = "lwc_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Agent requests carry base64 screenshots from computer use.
const DEFAULT_MAX_RESPONSES_BODY_BYTES = 40 * 1024 * 1024;
const DEFAULT_RESPONSES_RATE_LIMIT = 30;
const RESPONSES_RATE_WINDOW_MS = 60 * 1000;
const REASONING_EFFORT_HEADER = "x-login-with-chatgpt-reasoning-effort";
const REASONING_EFFORTS = new Set<ReasoningEffort>(["none", "low", "medium", "high", "xhigh", "max", "ultra"]);

export interface ResponsesProxyPolicy {
  /** Restricts which model ids `/responses` accepts. Unset allows any model. */
  allowedModels?: readonly string[];
  maxRequestBytes?: number;
  /** Per-session fixed-window limit for `/responses`. Off when omitted. */
  rateLimit?: {
    /** Requests per minute. Defaults to 30. */
    limit?: number;
    store: KeyValueStore<RateLimitBucket>;
  };
}

/** Fixed-window rate counter persisted per session id. */
export interface RateLimitBucket {
  count: number;
  resetAt: number;
}

export interface CreateChatGPTHandlerOptions extends ChatGPTConfig {
  /**
   * Signs session cookies and encrypts tokens at rest. Without one an
   * ephemeral secret is generated and sessions do not survive a restart.
   */
  secret?: string;
  sessionStore: KeyValueStore<StoredSession>;
  responsesProxy?: ResponsesProxyPolicy;
  /**
   * Extra origins allowed to send cookie-authenticated non-GET requests.
   * Browser requests from any other origin are rejected with 403.
   */
  allowedOrigins?: readonly string[];
  now?: () => number;
}

/** Login state safe to return to the browser. */
export interface PublicSession {
  status: LoginStatus;
  user?: ChatGPTUser;
}

export interface ChatGPTHandler {
  basePath: string;
  /** Handles a request routed to `${basePath}/*`. Returns 404 for unknown routes. */
  handler: (request: Request) => Promise<Response>;
  /**
   * Creates a fetch bound to the request's session cookie that routes calls
   * through {@link handler}, so callers never see raw tokens.
   */
  proxyFetch: (request: Request) => typeof fetch;
  getSession: (request: Request) => Promise<PublicSession>;
  /** Returns the signed-in account's available model slugs. */
  getModels: (request: Request) => Promise<string[] | undefined>;
}

/** Creates the backend for the Login with ChatGPT flow, mounted at `/api/chatgpt/*`. */
export function createChatGPTHandler(options: CreateChatGPTHandlerOptions): ChatGPTHandler {
  const config = resolveConfig(options);
  const now = options.now ?? Date.now;
  const secret = options.secret ?? createEphemeralSecret();
  const responsesProxy = options.responsesProxy ?? {};
  const maxResponsesBodyBytes = responsesProxy.maxRequestBytes ?? DEFAULT_MAX_RESPONSES_BODY_BYTES;

  const allowedOrigins = new Set<string>();
  for (const origin of options.allowedOrigins ?? []) {
    try {
      allowedOrigins.add(new URL(origin).origin);
    } catch {
      throw new TypeError(`Invalid origin in allowedOrigins: "${origin}". Expected e.g. "https://app.example.com".`);
    }
  }

  const rateLimit = responsesProxy.rateLimit
    ? {
        limit: responsesProxy.rateLimit.limit ?? DEFAULT_RESPONSES_RATE_LIMIT,
        store: responsesProxy.rateLimit.store,
      }
    : undefined;

  const sessions = new SessionManager({
    config,
    store: options.sessionStore,
    sessionTtlMs: SESSION_TTL_MS,
    secret,
    now,
  });

  function createProxyFetch(sourceRequest: Request): typeof fetch {
    const sourceUrl = new URL(sourceRequest.url);
    const sourceCookie = sourceRequest.headers.get("cookie");
    const sourceOrigin = sourceRequest.headers.get("origin") ?? sourceUrl.origin;

    return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const proxied = await toProxyRequest(input, init, {
        baseUrl: sourceUrl,
        cookie: sourceCookie,
        origin: sourceOrigin,
      });
      return handler(proxied);
    }) as typeof fetch;
  }

  async function readSessionId(request: Request): Promise<string | undefined> {
    const signed = readCookie(request, COOKIE_NAME);
    if (!signed) return undefined;
    return unsign(signed, secret);
  }

  async function issueSessionCookie(request: Request, sessionId: string): Promise<string> {
    const signed = await sign(sessionId, secret);
    return serializeCookie(COOKIE_NAME, signed, {
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
      secure: isSecureRequest(request),
    });
  }

  function clearCookie(request: Request): string {
    return serializeCookie(COOKIE_NAME, "", { maxAge: 0, secure: isSecureRequest(request) });
  }

  /**
   * Cookie-authenticated non-GET routes only accept browser requests from the
   * handler's own origin or `allowedOrigins` (CSRF). Requests without an
   * `Origin` header are non-browser clients and cannot carry a victim's cookie.
   */
  function checkOrigin(request: Request): Response | undefined {
    const origin = request.headers.get("origin");
    if (!origin) return undefined;
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return originNotAllowed(origin); // includes the opaque "null" origin
    }
    if (parsed.origin === getRequestOrigin(request)) return undefined;
    if (allowedOrigins.has(parsed.origin)) return undefined;
    return originNotAllowed(parsed.origin);
  }

  async function checkRateLimit(sessionId: string): Promise<Response | undefined> {
    if (!rateLimit) return undefined;
    const nowMs = now();
    const bucket = await rateLimit.store.update(sessionId, (current) => {
      const next = !current || current.resetAt <= nowMs
        ? { count: 1, resetAt: nowMs + RESPONSES_RATE_WINDOW_MS }
        : { ...current, count: current.count + 1 };
      return {
        value: next,
        ttlMs: Math.max(1, next.resetAt - nowMs),
      };
    });
    if (bucket.count > rateLimit.limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000));
      const headers = new Headers({ "retry-after": String(retryAfterSeconds) });
      return json({ error: "rate_limited", retryAfterSeconds }, { status: 429, headers });
    }
    return undefined;
  }

  async function handleLogin(request: Request): Promise<Response> {
    let sessionId = await readSessionId(request);
    const headers = new Headers();
    if (!sessionId) {
      sessionId = randomToken(24);
      headers.append("Set-Cookie", await issueSessionCookie(request, sessionId));
    }
    const { device } = await sessions.startDeviceLogin(sessionId);
    return json(
      {
        status: "pending" satisfies LoginStatus,
        userCode: device.userCode,
        verificationUrl: device.verificationUrl,
        interval: device.interval,
        expiresAt: device.expiresAt,
      },
      { headers },
    );
  }

  async function handleStatus(request: Request): Promise<Response> {
    const sessionId = await readSessionId(request);
    if (!sessionId) return json({ status: "unauthenticated" satisfies LoginStatus });
    const data = await sessions.advance(sessionId);
    return json(toPublic(data));
  }

  async function getSession(request: Request): Promise<PublicSession> {
    const sessionId = await readSessionId(request);
    if (!sessionId) return { status: "unauthenticated" };
    const data = await sessions.load(sessionId);
    return data ? toPublic(data) : { status: "unauthenticated" };
  }

  async function handleLogout(request: Request): Promise<Response> {
    const sessionId = await readSessionId(request);
    if (sessionId) await sessions.delete(sessionId);
    return json(
      { status: "unauthenticated" satisfies LoginStatus },
      { headers: new Headers({ "Set-Cookie": clearCookie(request) }) },
    );
  }

  async function handleModels(request: Request): Promise<Response> {
    try {
      const models = await getModelsForRequest(request);
      if (!models) {
        return json({ error: "not_authenticated" }, { status: 401 });
      }
      return json({ models });
    } catch (error) {
      if (error instanceof ChatGPTAuthError) {
        return json(
          { models: [], error: error.code, message: error.message, status: error.status },
          { status: error.status ?? 502 },
        );
      }
      throw error;
    }
  }

  async function getModelsForRequest(request: Request): Promise<string[] | undefined> {
    const sessionId = await readSessionId(request);
    const tokens = sessionId ? await sessions.getFreshTokens(sessionId) : undefined;
    if (!tokens?.accessToken || !tokens.accountId) {
      return undefined;
    }
    return listCodexModels({
      config,
      getAuth: () => ({ accessToken: tokens.accessToken, accountId: tokens.accountId as string }),
    });
  }

  async function handleResponses(request: Request): Promise<Response> {
    const sessionId = await readSessionId(request);
    if (!sessionId) return json({ error: "not_authenticated" }, { status: 401 });
    // Rate limit before touching tokens so throttled requests are cheap.
    const limited = await checkRateLimit(sessionId);
    if (limited) return limited;
    const tokens = await sessions.getFreshTokens(sessionId);
    if (!tokens?.accessToken || !tokens.accountId) {
      return json({ error: "not_authenticated" }, { status: 401 });
    }

    const codexFetch = createCodexFetch({
      config,
      getAuth: () => ({ accessToken: tokens.accessToken, accountId: tokens.accountId as string }),
    });

    const reasoningEffort = readReasoningEffortHeader(request);
    if (reasoningEffort instanceof Response) return reasoningEffort;

    const payload = await prepareResponsesPayload(request, {
      allowedModels: responsesProxy.allowedModels,
      maxRequestBytes: maxResponsesBodyBytes,
      reasoningEffort,
    });
    if (payload instanceof Response) return payload;

    try {
      const upstream = await codexFetch(`${config.codexBaseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: payload,
        signal: request.signal,
      });
      // Surface upstream errors instead of forwarding an empty body, which the
      // AI SDK reports only as a generic "No output" error.
      if (!upstream.ok) {
        const errorDetail = (await upstream.text()).slice(0, 2000);
        console.error(
          `[login-with-chatgpt] responses_request_failed (upstream status ${upstream.status}).` +
            (process.env.NODE_ENV === "production" ? "" : ` ${errorDetail}`),
        );
        return json({ error: "responses_request_failed", status: upstream.status, detail: errorDetail }, { status: upstream.status });
      }
      const headers = new Headers();
      headers.set("content-type", upstream.headers.get("content-type") ?? "text/event-stream");
      headers.set("cache-control", "no-store");
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (error) {
      if (error instanceof ChatGPTAuthError) {
        return json({ error: error.code, message: error.message }, { status: 502 });
      }
      throw error;
    }
  }

  const routes: Record<string, Partial<Record<string, (request: Request) => Promise<Response>>>> = {
    "/login": { POST: handleLogin },
    "/status": { GET: handleStatus },
    "/session": { GET: async (request) => json(await getSession(request)) },
    "/logout": { POST: handleLogout },
    "/responses": { POST: handleResponses },
    "/models": { GET: handleModels },
  };

  const handler = async (request: Request): Promise<Response> => {
    const route = matchRoute(new URL(request.url).pathname);
    const methods = route === undefined ? undefined : routes[route];
    if (!methods) return new Response("Not found", { status: 404 });
    const method = methods[request.method];
    if (!method) {
      return new Response("Method not allowed", {
        status: 405,
        headers: { Allow: Object.keys(methods).join(", ") },
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      const blocked = checkOrigin(request);
      if (blocked) return blocked;
    }
    return method(request);
  };

  return {
    basePath: BASE_PATH,
    handler,
    proxyFetch: createProxyFetch,
    getSession,
    getModels: getModelsForRequest,
  };
}

async function toProxyRequest(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  options: {
    baseUrl: URL;
    cookie: string | null;
    origin: string;
  },
): Promise<Request> {
  const inputRequest = input instanceof Request ? input : undefined;
  const inputUrl =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : inputRequest ? inputRequest.url : String(input);
  const url = new URL(inputUrl, options.baseUrl.origin);
  const method = init?.method ?? inputRequest?.method ?? "GET";
  const headers = new Headers(inputRequest?.headers);
  if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  if (options.cookie) headers.set("cookie", options.cookie);
  if (!headers.has("origin")) headers.set("origin", options.origin);

  let body: BodyInit | undefined;
  if (method !== "GET" && method !== "HEAD") {
    body = init?.body ?? (inputRequest && inputRequest.body ? await inputRequest.clone().text() : undefined);
  }

  return new Request(url.toString(), {
    method,
    headers,
    body,
    signal: init?.signal ?? inputRequest?.signal,
  });
}

function toPublic(data: { status: LoginStatus; user?: ChatGPTUser }): PublicSession {
  return data.user ? { status: data.status, user: data.user } : { status: data.status };
}

function matchRoute(pathname: string): string | undefined {
  if (pathname === BASE_PATH) return "/";
  if (pathname.startsWith(`${BASE_PATH}/`)) return pathname.slice(BASE_PATH.length);
  return undefined;
}

async function prepareResponsesPayload(
  request: Request,
  options: {
    allowedModels?: readonly string[];
    maxRequestBytes: number;
    reasoningEffort?: ReasoningEffort;
  },
): Promise<string | Response> {
  const text = await readTextBody(request, options.maxRequestBytes);
  if (text === undefined) {
    return json(
      { error: "responses_request_too_large", maxRequestBytes: options.maxRequestBytes },
      { status: 413 },
    );
  }

  try {
    const parsed = JSON.parse(text);
    if (!isRecord(parsed)) {
      return json({ error: "invalid_responses_request", message: "Expected a JSON object body." }, { status: 400 });
    }
    if (parsed.model === undefined) parsed.model = DEFAULT_MODEL;
    if (typeof parsed.model !== "string" || parsed.model.length === 0) {
      return json({ error: "invalid_responses_request", message: "`model` must be a string." }, { status: 400 });
    }
    if (options.allowedModels && !options.allowedModels.includes(parsed.model)) {
      return json({ error: "model_not_allowed", model: parsed.model }, { status: 403 });
    }
    if (options.reasoningEffort) {
      parsed.reasoning = {
        ...(isRecord(parsed.reasoning) ? parsed.reasoning : {}),
        effort: options.reasoningEffort,
      };
    }
    return JSON.stringify(parsed);
  } catch {
    return json({ error: "invalid_responses_request", message: "Expected a JSON object body." }, { status: 400 });
  }
}

function readReasoningEffortHeader(request: Request): ReasoningEffort | Response | undefined {
  const value = request.headers.get(REASONING_EFFORT_HEADER);
  if (!value) return undefined;
  const effort = value.trim().toLowerCase();
  if (REASONING_EFFORTS.has(effort as ReasoningEffort)) return effort as ReasoningEffort;
  return json({ error: "invalid_reasoning_effort", reasoningEffort: value }, { status: 400 });
}

function originNotAllowed(origin: string): Response {
  return json(
    {
      error: "origin_not_allowed",
      origin,
      message: "Cross-origin request rejected. Add your frontend's origin to `allowedOrigins` if this is intentional.",
    },
    { status: 403 },
  );
}

/** `true` when the client connection is HTTPS, including behind a TLS-terminating proxy. */
function isSecureRequest(request: Request): boolean {
  return (forwardedProtocol(request) ?? new URL(request.url).protocol) === "https:";
}

function getRequestOrigin(request: Request): string {
  const url = new URL(request.url);
  return `${forwardedProtocol(request) ?? url.protocol}//${url.host}`;
}

function forwardedProtocol(request: Request): "http:" | "https:" | undefined {
  const value = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (value === "http" || value === "https") return `${value}:`;
  return undefined;
}

function json(data: unknown, init: { status?: number; headers?: Headers } = {}): Response {
  const headers = init.headers ?? new Headers();
  headers.set("content-type", "application/json");
  headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(data), { status: init.status ?? 200, headers });
}

let warnedAboutSecret = false;
function createEphemeralSecret(): string {
  if (!warnedAboutSecret) {
    warnedAboutSecret = true;
    console.warn(
      "[login-with-chatgpt] No `secret` provided. Using an ephemeral one. Sessions won't survive restarts or span instances. Set `secret` in production.",
    );
  }
  return randomToken(32);
}
