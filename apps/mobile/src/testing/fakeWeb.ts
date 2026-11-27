import { Effect, Layer } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

/** A request as the fake web app sees it. */
export interface FakeRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  /** The JSON body, or undefined when there is none. */
  readonly body: unknown;
}

/** Answers a request; failing with an `Error` drops the connection. */
export type FakeHandler = (request: FakeRequest) => Effect.Effect<Response, Error>;

const decoder = new TextDecoder();

/** An `HttpClient` whose requests `handler` answers in-process. */
export const layerFakeWeb = (handler: FakeHandler) =>
  Layer.succeed(HttpClient.HttpClient)(HttpClient.make((request, url) => {
    const body = request.body._tag === "Uint8Array" ? JSON.parse(decoder.decode(request.body.body)) : undefined;
    return handler({ method: request.method, url, headers: request.headers, body }).pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      Effect.mapError((cause) =>
        new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) })),
    );
  }));
