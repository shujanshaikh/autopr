import { runChunks } from "@autopr/shared/run-stream";
import { readUIMessageStream } from "ai";
import { Context, Layer, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const httpClient = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(HttpClient.TracerPropagationEnabled, false)),
);

function subAgentChunks(api: string, signal: AbortSignal) {
  const chunks = runChunks({
    request: (startIndex) => {
      const url = new URL(api, globalThis.location?.origin ?? "http://localhost");
      url.searchParams.set("startIndex", String(startIndex));
      return HttpClient.execute(HttpClientRequest.get(url));
    },
  });
  return Stream.toReadableStreamWith(chunks.pipe(Stream.provide(httpClient)), Context.empty(), { signal });
}

export function readSubAgentMessages(api: string, signal: AbortSignal) {
  return readUIMessageStream({ stream: subAgentChunks(api, signal) });
}
