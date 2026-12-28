import {
  runChunks,
  RunStreamError,
  RunStreamReadFailed,
  type RunStreamStatus,
} from "@autopr/shared/run-stream";
import { ASSISTANT_MESSAGE_ID_HEADER, TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream-headers";
import { threadApi } from "@autopr/shared/web-api";
import type { UIMessage } from "ai";
import { Effect, Latch, Option, Queue, Schema, Stream } from "effect";
import { HttpClientRequest } from "effect/http";
import type { AppStateStatus } from "react-native";

import { errorResponse } from "../api/http";
import { WebApi } from "../api/WebApi";
import { ReplyReader } from "./replyReader";

const isRunStreamError = Schema.is(RunStreamError);

export type CopyMessage = () => UIMessage;

export class ReplyConnection {
  private readonly allowed = Latch.makeUnsafe(true);
  private request = new AbortController();

  readonly signal = Effect.map(this.allowed.await, () => this.request.signal);

  constructor(state: AppStateStatus) {
    this.follow(state);
  }

  follow(state: AppStateStatus) {
    if (state === "background") {
      this.allowed.closeUnsafe();
      this.request.abort();
      return;
    }
    if (this.request.signal.aborted) this.request = new AbortController();
    this.allowed.openUnsafe();
  }
}

export const agentRunMessages = (options: {
  readonly projectId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly assistantMessageId?: string;
  readonly connection: ReplyConnection;
  readonly onStatus: (status: RunStreamStatus) => Effect.Effect<void>;
}): Stream.Stream<CopyMessage, RunStreamError, WebApi> =>
  Stream.callback<CopyMessage, RunStreamError, WebApi>(Effect.fnUntraced(function* (updates) {
    const webApi = yield* WebApi;
    const path = threadApi(options.projectId, options.threadId, `/agent/${encodeURIComponent(options.runId)}/stream`);
    const chunks = runChunks({
      request: (startIndex) =>
        webApi.execute(HttpClientRequest.get(path).pipe(
          HttpClientRequest.setUrlParam("startIndex", String(startIndex)),
          HttpClientRequest.accept("text/event-stream"),
        )),
      onStatus: options.onStatus,
      readSignal: options.connection.signal,
    });
    const context = yield* Effect.context<never>();
    const reader: ReplyReader = new ReplyReader({
      messageId: options.assistantMessageId ?? "",
      open: (signal) => Stream.toReadableStreamWith(chunks, context, { signal }),
      onChange: () => Queue.offerUnsafe(updates, reader.copyMessage),
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => void reader.stop()));
    yield* Effect.promise(() => reader.resumeStream());
    const error = reader.error;
    if (error) {
      return yield* isRunStreamError(error) ? error : new RunStreamError({ reason: new RunStreamReadFailed({ cause: error }) });
    }
    yield* Queue.end(updates);
  }), { bufferSize: 1, strategy: "sliding" });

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
