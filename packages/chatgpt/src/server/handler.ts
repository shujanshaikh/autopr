import { Config, Context, Duration, Effect, Layer, Option, Predicate, Schema, Stream } from "effect";
import { SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { Cookies, type HttpClient } from "effect/http";
import { CodexClient, ReasoningEffort } from "../core/codex.ts";
import type { ChatGPTAuthError, ChatGPTAuthErrorReason, ChatGPTStoreError } from "../core/errors.ts";
import { ChatGPTOAuth } from "../core/oauth.ts";
import type { ChatGPTUser, LoginStatus } from "../core/types.ts";
import { SessionCipher } from "./cipher.ts";
import { RateLimiter } from "./rate-limit.ts";
import { ChatGPTSessions, SESSION_TTL, type SessionData, SessionStore } from "./sessions.ts";

export const BASE_PATH = "/api/chatgpt";
const COOKIE_NAME = "lwc_session";
// Agent requests carry base64 screenshots from computer use.
const DEFAULT_MAX_RESPONSES_BODY_BYTES = 40 * 1024 * 1024;
/** Callers set this to override the reasoning effort of a proxied Responses request. */
export const REASONING_EFFORT_HEADER = "x-login-with-chatgpt-reasoning-effort";

export interface ChatGPTServerOptions {
  /**
   * Extra origins allowed to send cookie-authenticated non-GET requests.
   * Browser requests from any other origin are rejected with 403.
   */
  allowedOrigins?: readonly string[];
  /** Restricts which model ids `/responses` accepts. Unset allows any model. */
  allowedModels?: readonly string[];
  maxRequestBytes?: number;
}

export interface ServerConfig {
  readonly allowedOrigins: ReadonlySet<string>;
  readonly allowedModels: ReadonlyArray<string> | undefined;
  readonly maxRequestBytes: number;
}

/** Normalizes server options; throws a `TypeError` naming an origin that is not a URL. */
export function resolveServerConfig(options: ChatGPTServerOptions = {}): ServerConfig {
  const allowedOrigins = new Set<string>();
  for (const origin of options.allowedOrigins ?? []) {
    if (!URL.canParse(origin)) {
      throw new TypeError(`Invalid origin in allowedOrigins: "${origin}". Expected e.g. "https://app.example.com".`);
    }
    allowedOrigins.add(new URL(origin).origin);
  }
  return {
    allowedOrigins,
    allowedModels: options.allowedModels,
    maxRequestBytes: options.maxRequestBytes ?? DEFAULT_MAX_RESPONSES_BODY_BYTES,
  };
}

/** Origin and `/responses` proxy policy. Defaults to same-origin only, any model, 40 MiB bodies. */
export const ChatGPTServerConfig = Context.Reference<ServerConfig>("@autopr/chatgpt/server/handler/ChatGPTServerConfig", {
  defaultValue: () => resolveServerConfig(),
});

export const layerServerConfig = (options: ChatGPTServerOptions): Layer.Layer<never> =>
  Layer.sync(ChatGPTServerConfig, () => resolveServerConfig(options));

const envList = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Config.map((value) => value.split(",").map((item) => item.trim()).filter(Boolean)),
  );

/** Reads `LWC_ALLOWED_ORIGINS` and `LWC_ALLOWED_MODELS` (comma-separated). */
export const layerServerConfigFromEnv: Layer.Layer<never, Config.ConfigError> = Layer.effect(
  ChatGPTServerConfig,
  Effect.gen(function* () {
    const allowedOrigins = yield* envList("LWC_ALLOWED_ORIGINS");
    const allowedModels = yield* envList("LWC_ALLOWED_MODELS");
    return resolveServerConfig({
      allowedOrigins,
      allowedModels: allowedModels.length > 0 ? allowedModels : undefined,
    });
  }),
);

/** Login state safe to return to the browser. */
export interface PublicSession {
  readonly status: LoginStatus;
  readonly user?: ChatGPTUser;
}

/**
 * The `/api/chatgpt/*` backend: cookie sessions with encrypted tokens, the
 * device login, model discovery, and the authenticated `/responses` proxy.
 */
export class ChatGPTHandler extends Context.Service<
  ChatGPTHandler,
  {
    /**
     * Handles a request routed to `/api/chatgpt/*`; unknown routes are 404.
     * It deliberately ignores `request.signal` except for the upstream
     * `/responses` request, so a client that disconnects mid-refresh cannot
     * drop a rotated token before it is saved. Store and auth failures that
     * no route answers are defects.
     */
    readonly handle: (request: Request) => Effect.Effect<Response>;
    readonly getSession: (request: Request) => Effect.Effect<PublicSession, ChatGPTStoreError>;
    /** The signed-in account's model slugs, or `None` when the request has no signed-in session. */
    readonly getModels: (
      request: Request,
    ) => Effect.Effect<Option.Option<ReadonlyArray<string>>, ChatGPTAuthError | ChatGPTStoreError>;
  }
>()("@autopr/chatgpt/server/handler/ChatGPTHandler") {
  static readonly layer: Layer.Layer<
    ChatGPTHandler,
    never,
    SessionStore | SessionCipher | RateLimiter | HttpClient.HttpClient
  > = Layer.effect(ChatGPTHandler, Effect.suspend(() => make)).pipe(
    Layer.provide(ChatGPTSessions.layer),
    Layer.provide(Layer.mergeAll(ChatGPTOAuth.layer, CodexClient.layer, SecureRandom.layerWebCrypto)),
  );
}

/** Runs one `/api/chatgpt/*` request through the {@link ChatGPTHandler} service. */
export const handleChatGPTRequest = (request: Request): Effect.Effect<Response, never, ChatGPTHandler> =>
  ChatGPTHandler.use((handler) => handler.handle(request));

const make = Effect.gen(function* () {
  const sessions = yield* ChatGPTSessions;
  const codex = yield* CodexClient;
  const cipher = yield* SessionCipher;
  const limiter = yield* RateLimiter;
  const random = yield* SecureRandom.SecureRandom;
  const server = yield* ChatGPTServerConfig;

  const reject = (reason: RejectionReason) => Effect.fail(new RequestRejected({ reason }));

  const readSessionId = (request: Request) => {
    const signed = Cookies.parseHeader(request.headers.get("cookie") ?? "")[COOKIE_NAME];
    return signed ? cipher.unsign(signed) : Effect.succeedNone;
  };

  const requireSessionId = (request: Request) =>
    Effect.flatMap(
      readSessionId(request),
      Option.match({ onNone: () => reject(new Unauthenticated({})), onSome: Effect.succeed }),
    );

  const getSession = Effect.fn("ChatGPTHandler.getSession")(function* (request: Request) {
    const sessionId = yield* readSessionId(request);
    if (Option.isNone(sessionId)) return UNAUTHENTICATED;
    return Option.match(yield* sessions.load(sessionId.value), { onNone: () => UNAUTHENTICATED, onSome: toPublic });
  });

  const getModels = Effect.fn("ChatGPTHandler.getModels")(function* (request: Request) {
    const sessionId = yield* readSessionId(request);
    if (Option.isNone(sessionId)) return Option.none();
    const tokens = Option.getOrUndefined(yield* sessions.freshTokens(sessionId.value));
    if (!tokens?.accountId) return Option.none();
    return Option.some(yield* codex.listModels({ accessToken: tokens.accessToken, accountId: tokens.accountId }));
  });

  const login = Effect.fn("ChatGPTHandler.login")(function* (request: Request) {
    const headers = new Headers();
    let sessionId = Option.getOrUndefined(yield* readSessionId(request));
    if (!sessionId) {
      sessionId = Base64Url.encode(yield* random.randomBytes(24));
      const signed = yield* cipher.sign(sessionId);
      headers.append("Set-Cookie", sessionCookie(request, signed, SESSION_TTL));
    }
    const device = yield* sessions.startDeviceLogin(sessionId);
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
  });

  const status = Effect.fn("ChatGPTHandler.status")(function* (request: Request) {
    const sessionId = yield* readSessionId(request);
    if (Option.isNone(sessionId)) return json(UNAUTHENTICATED);
    return json(toPublic(yield* sessions.advance(sessionId.value)));
  });

  const logout = Effect.fn("ChatGPTHandler.logout")(function* (request: Request) {
    const sessionId = yield* readSessionId(request);
    if (Option.isSome(sessionId)) yield* sessions.delete(sessionId.value);
    return json(UNAUTHENTICATED, { headers: new Headers({ "Set-Cookie": sessionCookie(request, "", Duration.zero) }) });
  });

  const models = Effect.fn("ChatGPTHandler.models")(
    function* (request: Request) {
      return Option.match(yield* getModels(request), {
        onNone: () => json({ error: "not_authenticated" }, { status: 401 }),
        onSome: (models) => json({ models }),
      });
    },
    Effect.catchTag("ChatGPTAuthError", (error) =>
      Effect.succeed(
        json(
          { models: [], error: errorCode(error.reason), message: error.message, status: error.status },
          { status: error.status ?? 502 },
        ),
      ),
    ),
  );

  /** Reads at most `maxBytes`, stopping the stream before an oversized body is buffered. */
  const readTextBody = Effect.fnUntraced(function* (request: Request, maxBytes: number) {
    const contentLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) return Option.none<string>();
    const body = request.body;
    if (!body) return Option.some("");
    const chunks: Uint8Array[] = [];
    let size = 0;
    yield* Stream.fromReadableStream({ evaluate: () => body, onError: (cause) => cause }).pipe(
      Stream.runForEachWhile((chunk) =>
        Effect.sync(() => {
          size += chunk.byteLength;
          if (size > maxBytes) return false;
          chunks.push(chunk);
          return true;
        }),
      ),
      Effect.orDie,
    );
    if (size > maxBytes) return Option.none<string>();
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return Option.some(new TextDecoder().decode(bytes));
  });

  const readResponsesPayload = Effect.fnUntraced(function* (request: Request, effort: ReasoningEffort | undefined) {
    const text = yield* readTextBody(request, server.maxRequestBytes);
    if (Option.isNone(text)) {
      return yield* reject(new RequestTooLarge({ maxRequestBytes: server.maxRequestBytes }));
    }
    const body = Schema.decodeUnknownOption(JsonObject)(text.value);
    if (Option.isNone(body)) {
      return yield* reject(new InvalidResponsesRequest({ message: "Expected a JSON object body." }));
    }
    const fields = Schema.decodeUnknownOption(ResponsesModel)(body.value);
    if (Option.isNone(fields)) {
      return yield* reject(new InvalidResponsesRequest({ message: "`model` must be a string." }));
    }
    const { model } = fields.value;
    if (server.allowedModels && !server.allowedModels.includes(model)) {
      return yield* reject(new ModelNotAllowed({ model }));
    }
    if (!effort) return body.value;
    const reasoning = body.value["reasoning"];
    return { ...body.value, reasoning: { ...(Predicate.isObject(reasoning) ? reasoning : {}), effort } };
  });

  const responses = Effect.fn("ChatGPTHandler.responses")(function* (request: Request) {
    const sessionId = yield* requireSessionId(request);
    // Rate limit before touching tokens so throttled requests are cheap.
    const retryAfter = yield* limiter.consume(sessionId);
    if (Option.isSome(retryAfter)) return yield* reject(new RateLimited({ retryAfterSeconds: retryAfter.value }));
    const tokens = Option.getOrUndefined(yield* sessions.freshTokens(sessionId));
    if (!tokens?.accountId) return yield* reject(new Unauthenticated({}));

    const effort = request.headers.get(REASONING_EFFORT_HEADER);
    const reasoningEffort = effort ? effort.trim().toLowerCase() : undefined;
    if (effort && !Schema.is(ReasoningEffort)(reasoningEffort)) {
      return yield* reject(new InvalidReasoningEffort({ reasoningEffort: effort }));
    }
    const payload = yield* readResponsesPayload(
      request,
      Schema.is(ReasoningEffort)(reasoningEffort) ? reasoningEffort : undefined,
    );

    // Until the body streams, a client that goes away interrupts the upstream exchange.
    const followClient = Effect.raceFirst(
      Effect.mapError(
        whenAborted(request.signal),
        (cause) => new RequestRejected({ reason: new RequestAborted({ cause }) }),
      ),
    );
    const upstream = yield* codex
      .responses({ accessToken: tokens.accessToken, accountId: tokens.accountId }, payload)
      .pipe(followClient);
    // Surface upstream errors instead of forwarding an empty body, which the
    // AI SDK reports only as a generic "No output" error.
    if (upstream.status < 200 || upstream.status >= 300) {
      const detail = (yield* upstream.text.pipe(Effect.orElseSucceed(() => ""), followClient)).slice(0, 2000);
      yield* Effect.logWarning("[login-with-chatgpt] responses_request_failed").pipe(
        Effect.annotateLogs({ upstreamStatus: upstream.status }),
      );
      yield* Effect.logDebug(detail);
      return json(
        { error: "responses_request_failed", status: upstream.status, detail },
        { status: upstream.status },
      );
    }
    const body = yield* upstream.stream.pipe(
      // A client that goes away mid-stream aborts the upstream body too.
      Stream.interruptWhen(whenAborted(request.signal)),
      Stream.toReadableStreamEffect(),
    );
    const headers = new Headers();
    headers.set("content-type", upstream.headers["content-type"] ?? "text/event-stream");
    headers.set("cache-control", "no-store");
    return new Response(body, { status: upstream.status, headers });
  });

  const routes: Record<
    string,
    Partial<
      Record<
        string,
        (request: Request) => Effect.Effect<Response, RequestRejected | ChatGPTAuthError | ChatGPTStoreError>
      >
    >
  > = {
    "/login": { POST: login },
    "/status": { GET: status },
    "/session": { GET: (request) => Effect.map(getSession(request), (session) => json(session)) },
    "/logout": { POST: logout },
    "/responses": { POST: responses },
    "/models": { GET: models },
  };

  const handle = (request: Request): Effect.Effect<Response> =>
    Effect.suspend(() => {
      const route = matchRoute(new URL(request.url).pathname);
      const methods = route === undefined ? undefined : routes[route];
      if (!methods) return Effect.succeed(new Response("Not found", { status: 404 }));
      const method = methods[request.method];
      if (!method) {
        return Effect.succeed(
          new Response("Method not allowed", { status: 405, headers: { Allow: Object.keys(methods).join(", ") } }),
        );
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        const blocked = checkOrigin(request, server.allowedOrigins);
        if (blocked) return reject(blocked);
      }
      return method(request);
    }).pipe(
      Effect.catchTag("RequestRejected", (error) => Effect.succeed(rejectionResponse(error.reason))),
      Effect.orDie,
    );

  return ChatGPTHandler.of({ handle, getSession, getModels });
});

const UNAUTHENTICATED: PublicSession = { status: "unauthenticated" };

const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const ResponsesModel = Schema.Struct({ model: Schema.NonEmptyString });

class Unauthenticated extends Schema.TaggedError<Unauthenticated>()("Unauthenticated", {}) {}
class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", { retryAfterSeconds: Schema.Number }) {}
class RequestTooLarge extends Schema.TaggedError<RequestTooLarge>()("RequestTooLarge", {
  maxRequestBytes: Schema.Number,
}) {}
class InvalidResponsesRequest extends Schema.TaggedError<InvalidResponsesRequest>()("InvalidResponsesRequest", {
  message: Schema.String,
}) {}
class ModelNotAllowed extends Schema.TaggedError<ModelNotAllowed>()("ModelNotAllowed", { model: Schema.String }) {}
class InvalidReasoningEffort extends Schema.TaggedError<InvalidReasoningEffort>()("InvalidReasoningEffort", {
  reasoningEffort: Schema.String,
}) {}
class OriginNotAllowed extends Schema.TaggedError<OriginNotAllowed>()("OriginNotAllowed", { origin: Schema.String }) {}
/** The client went away while waiting for Codex. */
class RequestAborted extends Schema.TaggedError<RequestAborted>()("RequestAborted", { cause: Schema.Defect() }) {}

const RejectionReason = Schema.Union([
  Unauthenticated,
  RateLimited,
  RequestTooLarge,
  InvalidResponsesRequest,
  ModelNotAllowed,
  InvalidReasoningEffort,
  OriginNotAllowed,
  RequestAborted,
]);
type RejectionReason = typeof RejectionReason.Type;

/** A request the handler answers with a 4xx instead of running it. */
class RequestRejected extends Schema.TaggedError<RequestRejected>()("RequestRejected", { reason: RejectionReason }) {}

function rejectionResponse(reason: RejectionReason): Response {
  switch (reason._tag) {
    case "Unauthenticated":
      return json({ error: "not_authenticated" }, { status: 401 });
    case "RateLimited":
      return json(
        { error: "rate_limited", retryAfterSeconds: reason.retryAfterSeconds },
        { status: 429, headers: new Headers({ "retry-after": String(reason.retryAfterSeconds) }) },
      );
    case "RequestTooLarge":
      return json({ error: "responses_request_too_large", maxRequestBytes: reason.maxRequestBytes }, { status: 413 });
    case "InvalidResponsesRequest":
      return json({ error: "invalid_responses_request", message: reason.message }, { status: 400 });
    case "ModelNotAllowed":
      return json({ error: "model_not_allowed", model: reason.model }, { status: 403 });
    case "InvalidReasoningEffort":
      return json({ error: "invalid_reasoning_effort", reasoningEffort: reason.reasoningEffort }, { status: 400 });
    case "OriginNotAllowed":
      return json(
        {
          error: "origin_not_allowed",
          origin: reason.origin,
          message:
            "Cross-origin request rejected. Add your frontend's origin to `allowedOrigins` if this is intentional.",
        },
        { status: 403 },
      );
    case "RequestAborted":
      return json({ error: "request_aborted" }, { status: 499 });
  }
}

/** The wire code for an auth failure, as `/models` reports it. */
function errorCode(reason: ChatGPTAuthErrorReason): string {
  switch (reason._tag) {
    case "DeviceCodeDisabled":
      return "device_code_disabled";
    case "DeviceCodeRequestFailed":
      return "device_code_request_failed";
    case "TokenExchangeFailed":
      return "token_exchange_failed";
    case "TokenRefreshFailed":
      return "token_refresh_failed";
    case "RefreshTokenInvalid":
      return "refresh_token_invalid";
    case "NotAuthenticated":
      return "not_authenticated";
    case "NetworkError":
      return "network_error";
    case "ModelsRequestFailed":
      return "models_request_failed";
  }
}

/** Fails with `signal.reason` once `signal` aborts. */
const whenAborted = (signal: AbortSignal) =>
  Effect.callback<never, unknown>((resume) => {
    const onAbort = () => resume(Effect.fail(signal.reason));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

/**
 * Cookie-authenticated non-GET routes only accept browser requests from the
 * handler's own origin or `allowedOrigins` (CSRF). Requests without an
 * `Origin` header are non-browser clients and cannot carry a victim's cookie.
 */
function checkOrigin(request: Request, allowedOrigins: ReadonlySet<string>): OriginNotAllowed | undefined {
  const origin = request.headers.get("origin");
  if (!origin) return undefined;
  // Includes the opaque "null" origin.
  if (!URL.canParse(origin)) return new OriginNotAllowed({ origin });
  const parsed = new URL(origin).origin;
  if (parsed === getRequestOrigin(request) || allowedOrigins.has(parsed)) return undefined;
  return new OriginNotAllowed({ origin: parsed });
}

function toPublic(data: SessionData): PublicSession {
  return data.user ? { status: data.status, user: data.user } : { status: data.status };
}

function matchRoute(pathname: string): string | undefined {
  if (pathname === BASE_PATH) return "/";
  if (pathname.startsWith(`${BASE_PATH}/`)) return pathname.slice(BASE_PATH.length);
  return undefined;
}

/** An HttpOnly, `SameSite=Lax` session cookie for a `Set-Cookie` header; a zero `maxAge` clears it. */
function sessionCookie(request: Request, value: string, maxAge: Duration.Duration): string {
  return Cookies.serializeCookie(
    Cookies.makeCookieUnsafe(COOKIE_NAME, value, {
      path: "/",
      maxAge,
      httpOnly: true,
      secure: isSecureRequest(request),
      sameSite: "lax",
    }),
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
