import { Context, Effect, Layer, Option, Predicate, type Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import { ChatGPTConfig } from "./config.ts";
import { DEFAULT_CODEX_INSTRUCTIONS, REASONING_ENCRYPTED_CONTENT } from "./constants.ts";
import { ChatGPTAuthError, ModelsRequestFailed, NetworkError } from "./errors.ts";
import { lenient } from "./internal/schema.ts";

/** Auth material required to call the Codex responses API. */
export interface CodexAuth {
  readonly accessToken: Redacted.Redacted<string>;
  readonly accountId: string;
}

/** Reasoning effort levels accepted by the Codex backend. */
export const ReasoningEffort = Schema.Literals(["none", "low", "medium", "high", "xhigh", "max", "ultra"]);
export type ReasoningEffort = typeof ReasoningEffort.Type;

/**
 * The ChatGPT-backed Codex API, authenticated as one account. Requests carry
 * `client_version` (the backend gates models on it) and must receive response
 * headers within `ChatGPTConfig.requestTimeout`; a streaming body may outlive
 * that deadline.
 */
export class CodexClient extends Context.Service<
  CodexClient,
  {
    /**
     * Sends a Responses request, adapted by {@link normalizeResponsesBody},
     * and succeeds with the upstream response whatever its status.
     */
    readonly responses: (
      auth: CodexAuth,
      body: Record<string, unknown>,
    ) => Effect.Effect<HttpClientResponse.HttpClientResponse, ChatGPTAuthError>;
    /** The account's currently available model slugs. */
    readonly listModels: (auth: CodexAuth) => Effect.Effect<ReadonlyArray<string>, ChatGPTAuthError>;
  }
>()("@autopr/chatgpt/core/codex/CodexClient") {
  static readonly layer: Layer.Layer<CodexClient, never, HttpClient.HttpClient> = Layer.effect(
    CodexClient,
    Effect.gen(function* () {
      const config = yield* ChatGPTConfig;
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.timeout(config.requestTimeout));

      const send = (auth: CodexAuth, request: HttpClientRequest.HttpClientRequest) =>
        request.pipe(
          HttpClientRequest.bearerToken(auth.accessToken),
          HttpClientRequest.setHeaders({
            "chatgpt-account-id": auth.accountId,
            "OpenAI-Beta": "responses=experimental",
            originator: config.originator,
          }),
          config.clientVersion ? HttpClientRequest.setUrlParam("client_version", config.clientVersion) : (r) => r,
          client.execute,
          Effect.catchTag("HttpClientError", (cause) =>
            Effect.fail(new ChatGPTAuthError({ reason: new NetworkError({ cause }), message: "Failed to reach Codex." })),
          ),
        );

      const responses = Effect.fn("CodexClient.responses")(function* (auth: CodexAuth, body: Record<string, unknown>) {
        return yield* send(
          auth,
          HttpClientRequest.post(`${config.codexBaseUrl}/responses`).pipe(
            HttpClientRequest.accept("text/event-stream"),
            HttpClientRequest.bodyJsonUnsafe(normalizeResponsesBody(body)),
          ),
        );
      });

      const listModels = Effect.fn("CodexClient.listModels")(function* (auth: CodexAuth) {
        const response = yield* send(
          auth,
          HttpClientRequest.get(`${config.codexBaseUrl}/models`).pipe(HttpClientRequest.acceptJson),
        );
        if (response.status < 200 || response.status >= 300) {
          const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
          return yield* new ChatGPTAuthError({
            reason: new ModelsRequestFailed({ status: response.status, body }),
            message: `Model list request failed (${response.status}).`,
          });
        }
        const json = yield* response.json.pipe(
          Effect.catchTag("HttpClientError", (cause) =>
            Effect.fail(
              new ChatGPTAuthError({
                reason: new ModelsRequestFailed({ status: response.status, cause }),
                message: "Model list endpoint returned an invalid JSON response.",
              }),
            ),
          ),
        );
        return extractCodexModelSlugs(json);
      });

      return CodexClient.of({ responses, listModels });
    }),
  );
}

/**
 * Adapts a standard OpenAI responses payload for the ChatGPT-backed Codex
 * endpoint. The backend runs **stateless** (`store: false`), which imposes
 * several non-obvious requirements — omitting any of them yields a stream with
 * no assistant text (`AI_NoOutputGeneratedError`):
 *
 * - `reasoning` must be configured (Codex models always reason).
 * - `include` must request `reasoning.encrypted_content` so reasoning can be
 *   carried across turns without server-side storage.
 * - input items must not carry server-side ids, and `item_reference` items
 *   (an AI SDK construct) must be removed.
 * - `max_output_tokens` / `max_completion_tokens` are rejected.
 *
 * Caller-provided values win over the defaults.
 */
export function normalizeResponsesBody(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };

  if (!Predicate.isString(out["instructions"])) {
    out["instructions"] = DEFAULT_CODEX_INSTRUCTIONS;
  }

  out["store"] = false;

  out["reasoning"] = {
    effort: "medium",
    summary: "auto",
    ...(Predicate.isObject(out["reasoning"]) ? out["reasoning"] : {}),
  };

  out["text"] = {
    verbosity: "medium",
    ...(Predicate.isObject(out["text"]) ? out["text"] : {}),
  };

  const include = new Set<string>(Array.isArray(out["include"]) ? out["include"].filter(Predicate.isString) : []);
  include.add(REASONING_ENCRYPTED_CONTENT);
  out["include"] = [...include];

  if (Array.isArray(out["input"])) {
    out["input"] = filterCodexInput(out["input"]);
  }

  delete out["max_output_tokens"];
  delete out["max_completion_tokens"];
  return out;
}

/**
 * Strips server-side ids from input items and removes `item_reference` entries,
 * which the stateless Codex API does not accept.
 */
export function filterCodexInput(input: ReadonlyArray<unknown>): unknown[] {
  const filtered: unknown[] = [];
  for (const item of input) {
    if (!Predicate.isObject(item)) {
      filtered.push(item);
      continue;
    }
    if (item["type"] === "item_reference") continue;
    const { id: _id, ...rest } = item;
    filtered.push(rest);
  }
  return filtered;
}

const ModelEntry = Schema.Struct({
  slug: lenient(Schema.String),
  id: lenient(Schema.String),
  model: lenient(Schema.String),
  name: lenient(Schema.String),
});

const ModelListEnvelope = Schema.Struct({
  models: lenient(Schema.Array(Schema.Unknown)),
  data: lenient(Schema.Array(Schema.Unknown)),
  items: lenient(Schema.Array(Schema.Unknown)),
  available_models: lenient(Schema.Array(Schema.Unknown)),
});

/**
 * Extracts model slugs from the shapes the ChatGPT backend has used for model
 * lists: an array, or an object wrapping one under `models`, `data`, `items`,
 * or `available_models`. Each entry is a slug string or an object naming it by
 * `slug`, `id`, `model`, or `name`. Unknown entries are ignored so callers get
 * a clean list while the raw endpoint remains undocumented.
 */
export function extractCodexModelSlugs(value: unknown): string[] {
  const lists = Array.isArray(value)
    ? [value]
    : Option.match(Schema.decodeUnknownOption(ModelListEnvelope)(value), {
        onNone: () => [],
        onSome: (envelope) => [envelope.models, envelope.data, envelope.items, envelope.available_models],
      });

  const slugs = new Set<string>();
  for (const list of lists) {
    for (const item of list ?? []) {
      const candidate = Predicate.isString(item)
        ? item
        : Option.match(Schema.decodeUnknownOption(ModelEntry)(item), {
            onNone: () => undefined,
            onSome: (entry) => entry.slug ?? entry.id ?? entry.model ?? entry.name,
          });
      const slug = candidate?.trim();
      if (slug) slugs.add(slug);
    }
  }
  return [...slugs];
}
