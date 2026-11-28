import { Context, Effect, Layer, Option, Predicate, type Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import { ChatGPTConfig } from "./config.ts";
import { DEFAULT_CODEX_INSTRUCTIONS, REASONING_ENCRYPTED_CONTENT } from "./constants.ts";
import { ChatGPTAuthError, ModelsRequestFailed, NetworkError } from "./errors.ts";
import { lenient } from "./internal/schema.ts";

export interface CodexAuth {
  readonly accessToken: Redacted.Redacted<string>;
  readonly accountId: string;
}

export const ReasoningEffort = Schema.Literals(["none", "low", "medium", "high", "xhigh", "max", "ultra"]);
export type ReasoningEffort = typeof ReasoningEffort.Type;

export class CodexClient extends Context.Service<
  CodexClient,
  {
    readonly responses: (
      auth: CodexAuth,
      body: Record<string, unknown>,
    ) => Effect.Effect<HttpClientResponse.HttpClientResponse, ChatGPTAuthError>;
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
  priority: lenient(Schema.Number),
  visibility: lenient(Schema.String),
});

const ModelListEnvelope = Schema.Struct({
  models: lenient(Schema.Array(Schema.Unknown)),
  data: lenient(Schema.Array(Schema.Unknown)),
  items: lenient(Schema.Array(Schema.Unknown)),
  available_models: lenient(Schema.Array(Schema.Unknown)),
});

export function extractCodexModelSlugs(value: unknown): string[] {
  const lists = Array.isArray(value)
    ? [value]
    : Option.match(Schema.decodeUnknownOption(ModelListEnvelope)(value), {
        onNone: () => [],
        onSome: (envelope) => [envelope.models, envelope.data, envelope.items, envelope.available_models],
      });

  const ranked = new Map<string, number>();
  for (const list of lists) {
    for (const item of list ?? []) {
      const entry = Predicate.isString(item)
        ? { slug: item, priority: undefined, visibility: undefined }
        : Option.getOrUndefined(Schema.decodeUnknownOption(ModelEntry)(item));
      if (!entry || entry.visibility === "hide") continue;
      const slug = (entry.slug ?? entry.id ?? entry.model ?? entry.name)?.trim();
      if (slug && !ranked.has(slug)) ranked.set(slug, entry.priority ?? Number.POSITIVE_INFINITY);
    }
  }
  return [...ranked].sort(([, a], [, b]) => a - b).map(([slug]) => slug);
}
