import {
  runChunks,
  RunStreamError,
  RunStreamReadFailed,
  type RunStreamStatus,
} from "@autopr/shared/run-stream";
import { ASSISTANT_MESSAGE_ID_HEADER, TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream-headers";
import { threadApi } from "@autopr/shared/web-api";
import { readUIMessageStream, type UIMessage } from "ai";
import { Effect, Option, Schema, Stream } from "effect";
import { HttpClientRequest } from "effect/http";

import { errorResponse } from "../api/http";
import { WebApi } from "../api/WebApi";

const isRunStreamError = Schema.is(RunStreamError);

export const agentRunMessages = (options: {
  readonly projectId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly initialMessage?: UIMessage;
  readonly onStatus: (status: RunStreamStatus) => Effect.Effect<void>;
}): Stream.Stream<UIMessage, RunStreamError, WebApi> =>
  Stream.unwrap(Effect.gen(function* () {
    const webApi = yield* WebApi;
    const path = threadApi(options.projectId, options.threadId, `/agent/${encodeURIComponent(options.runId)}/stream`);
    const chunks = runChunks({
      request: (startIndex) =>
        webApi.execute(HttpClientRequest.get(path).pipe(
          HttpClientRequest.setUrlParam("startIndex", String(startIndex)),
          HttpClientRequest.accept("text/event-stream"),
        )),
      onStatus: options.onStatus,
    });
    const reading = new AbortController();
    const context = yield* Effect.context<never>();
    return Stream.fromReadableStream({
      evaluate: () =>
        readUIMessageStream({
          message: options.initialMessage,
          stream: Stream.toReadableStreamWith(chunks, context, { signal: reading.signal }),
          terminateOnError: true,
        }),
      onError: (error) => isRunStreamError(error) ? error : new RunStreamError({ reason: new RunStreamReadFailed({ cause: error }) }),
    }).pipe(Stream.ensuring(Effect.sync(() => reading.abort())));
  }));

export class MissingRunId extends Schema.TaggedError<MissingRunId>()("MissingRunId", {}) {
  override get message() {
    return "The agent started without a live response ID.";
  }
}

export const startAgentRun = Effect.fn("startAgentRun")(function* (projectId: string, threadId: string, body: unknown) {
  const webApi = yield* WebApi;
  const response = yield* webApi.execute(
    HttpClientRequest.post(threadApi(projectId, threadId, "/agent")).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.bodyJsonUnsafe(body),
    ),
  );
  if (response.status < 200 || response.status >= 300) return yield* errorResponse(response);
  const runId = response.headers[TRIGGER_RUN_ID_HEADER];
  if (!runId) return yield* new MissingRunId();
  return { runId, assistantMessageId: Option.fromUndefinedOr(response.headers[ASSISTANT_MESSAGE_ID_HEADER]) };
});
