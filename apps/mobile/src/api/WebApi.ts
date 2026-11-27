import { Context, Effect, Layer, Option, Schema } from "effect";
import { HttpClientRequest, type HttpClientResponse } from "effect/http";

import { Session } from "../auth/Session";
import { decodeJson, jsonRequest, makeWebClient, SignedOut, WebApiError, withTimeout, type JsonRequestOptions } from "./http";

export class WebApi extends Context.Service<WebApi, {
  get<S extends Schema.Decoder<unknown>>(path: string, schema: S, options?: JsonRequestOptions): Effect.Effect<S["Type"], WebApiError>;
  post<S extends Schema.Decoder<unknown>>(path: string, body: unknown, schema: S, options?: JsonRequestOptions): Effect.Effect<S["Type"], WebApiError>;
  execute(request: HttpClientRequest.HttpClientRequest): Effect.Effect<HttpClientResponse.HttpClientResponse, WebApiError>;
}>()("@autopr/mobile/api/WebApi") {
  static readonly layer = Layer.effect(WebApi, Effect.gen(function* () {
    const session = yield* Session;
    const send = yield* makeWebClient;

    const execute = Effect.fn("WebApi.execute")(function* (request: HttpClientRequest.HttpClientRequest) {
      const token = yield* session.accessToken();
      if (Option.isNone(token)) return yield* new WebApiError({ reason: new SignedOut() });
      const response = yield* send(HttpClientRequest.bearerToken(request, token.value));
      if (response.status !== 401) return response;
      const refreshed = yield* session.accessToken(true);
      return Option.isSome(refreshed) ? yield* send(HttpClientRequest.bearerToken(request, refreshed.value)) : response;
    });

    const json = <S extends Schema.Decoder<unknown>>(request: HttpClientRequest.HttpClientRequest, schema: S, options?: JsonRequestOptions) =>
      execute(request).pipe(Effect.flatMap(decodeJson(schema)), withTimeout(options?.timeout));

    return WebApi.of({
      get: (path, schema, options) => json(jsonRequest("GET", path), schema, options).pipe(Effect.withSpan("WebApi.get", { attributes: { path } })),
      post: (path, body, schema, options) =>
        json(jsonRequest("POST", path, body), schema, options).pipe(Effect.withSpan("WebApi.post", { attributes: { path } })),
      execute,
    });
  }));
}
