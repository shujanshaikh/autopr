import { runChunks } from "@autopr/shared/run-stream";
import { threadApi } from "@autopr/shared/web-api";
import { readUIMessageStream, type UIMessage } from "ai";
import { Context, Layer, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { useEffect, useState } from "react";

const RENDER_EVERY_MS = 50;

const httpClient = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(HttpClient.TracerPropagationEnabled, false)),
);

export function subAgentStreamApi(projectId: string, threadId: string, runId: string, toolCallId: string) {
  return threadApi(projectId, threadId, `/agent/${encodeURIComponent(runId)}/sub-agents/${encodeURIComponent(toolCallId)}`);
}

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

export function useSubAgentLiveParts(api: string | undefined): UIMessage["parts"] | undefined {
  const [live, setLive] = useState<{ api: string; parts: UIMessage["parts"] }>();

  useEffect(() => {
    if (!api) return;
    const abort = new AbortController();
    let latest: UIMessage["parts"] | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const render = () => {
      timer = undefined;
      if (!abort.signal.aborted) setLive({ api, parts: latest ?? [] });
    };

    void (async () => {
      try {
        for await (const message of readUIMessageStream({ stream: subAgentChunks(api, abort.signal) })) {
          latest = [...message.parts];
          timer ??= setTimeout(render, RENDER_EVERY_MS);
        }
        clearTimeout(timer);
        render();
      } catch (error) {
        if (!abort.signal.aborted) console.error("Could not stream the sub-agent's activity", error);
      }
    })();

    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api]);

  return live && live.api === api ? live.parts : undefined;
}
