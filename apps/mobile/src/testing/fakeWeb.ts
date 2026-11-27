import { Effect, Layer } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

export interface FakeRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export type FakeHandler = (request: FakeRequest) => Effect.Effect<Response, Error>;

const decoder = new TextDecoder();

export const layerFakeWeb = (handler: FakeHandler) =>
  Layer.succeed(HttpClient.HttpClient)(HttpClient.make((request, url) => {
    const body = request.body._tag === "Uint8Array" ? JSON.parse(decoder.decode(request.body.body)) : undefined;
    return handler({ method: request.method, url, headers: request.headers, body }).pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      Effect.mapError((cause) =>
        new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) })),
    );
  }));
