import { runChunks, TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream";
import {
  type ChatRequestOptions,
  type ChatTransport,
  type PrepareReconnectToStreamRequest,
  type PrepareSendMessagesRequest,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { Context, Effect, Layer, Ref, Schema, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

interface SendMessagesOptions<UI_MESSAGE extends UIMessage> {
  trigger: "submit-message" | "regenerate-message";
  chatId: string;
  messageId?: string;
  messages: UI_MESSAGE[];
  abortSignal?: AbortSignal;
}

interface ReconnectToStreamOptions {
  chatId: string;
  abortSignal?: AbortSignal;
  startIndex?: number;
}

interface TriggerChatTransportOptions<UI_MESSAGE extends UIMessage> {
  api: string;
  fetch?: typeof fetch;
  onChatSendMessage?: (
    response: Response,
    options: SendMessagesOptions<UI_MESSAGE>,
  ) => void | Promise<void>;
  onChatEnd?: (options: { chatId: string; chunkIndex: number }) => void | Promise<void>;
  maxConsecutiveErrors?: number;
  reconnectDelayInMs?: number;
  prepareSendMessagesRequest?: PrepareSendMessagesRequest<UI_MESSAGE>;
  prepareReconnectToStreamRequest?: PrepareReconnectToStreamRequest;
}

/** The start request was refused or answered without a run to stream. */
export class AgentStartFailed extends Schema.TaggedError<AgentStartFailed>()("AgentStartFailed", {
  message: Schema.String,
}) {}

/** `path` resolved against the page, so relative app routes work like they do with `fetch`. */
const appUrl = (path: string) => new URL(path, globalThis.location?.origin ?? "http://localhost");

/** Calls a callback the app passed in; its failure fails the stream. */
const callback = <A>(evaluate: () => A | PromiseLike<A>) => Effect.promise(async () => await evaluate());

/**
 * AI SDK chat transport backed by Trigger.dev realtime streams.
 *
 * The POST only creates a task run and returns its ID. All assistant chunks
 * are consumed from the indexed GET stream, including the first connection,
 * so Vercel never owns the long-running agent request.
 */
export class TriggerChatTransport<UI_MESSAGE extends UIMessage>
  implements ChatTransport<UI_MESSAGE>
{
  private readonly httpClient: Layer.Layer<HttpClient.HttpClient>;
  private readonly maxConsecutiveErrors: number;
  private readonly reconnectDelayInMs: number;

  constructor(private readonly options: TriggerChatTransportOptions<UI_MESSAGE>) {
    const fetchImpl = options.fetch ?? fetch.bind(globalThis);
    this.httpClient = FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchImpl)),
      // Same-origin app routes; the browser sends no tracing headers.
      Layer.provide(Layer.succeed(HttpClient.TracerPropagationEnabled, false)),
    );
    // A durable run settles through the stream route, so connection failures must
    // not turn into a false run failure while Trigger.dev is still executing it.
    this.maxConsecutiveErrors = options.maxConsecutiveErrors === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(1, Math.floor(options.maxConsecutiveErrors));
    this.reconnectDelayInMs = Math.max(0, options.reconnectDelayInMs ?? 250);
  }

  async sendMessages(
    options: SendMessagesOptions<UI_MESSAGE> & ChatRequestOptions,
  ): Promise<ReadableStream<UIMessageChunk>> {
    return this.toReadableStream(Stream.unwrap(this.startRun(options)), options.abortSignal);
  }

  async reconnectToStream(
    options: ReconnectToStreamOptions & ChatRequestOptions,
  ): Promise<ReadableStream<UIMessageChunk> | null> {
    return this.toReadableStream(this.runStream(options), options.abortSignal);
  }

  private toReadableStream<E>(stream: Stream.Stream<UIMessageChunk, E, HttpClient.HttpClient>, signal?: AbortSignal) {
    return Stream.toReadableStreamWith(stream.pipe(Stream.provide(this.httpClient)), Context.empty(), { signal });
  }

  /** Starts the run, then streams it from its first chunk. */
  private startRun(options: SendMessagesOptions<UI_MESSAGE> & ChatRequestOptions) {
    const { api, prepareSendMessagesRequest: prepare, onChatSendMessage: onSend } = this.options;
    const runStream = (runId: string) => this.runStream(options, runId);
    return Effect.gen(function* () {
      const requestConfig = prepare
        ? yield* callback(() => prepare({
            id: options.chatId,
            messages: options.messages,
            requestMetadata: options.metadata,
            body: options.body,
            credentials: undefined,
            headers: options.headers,
            api,
            trigger: options.trigger,
            messageId: options.messageId,
          }))
        : undefined;
      const headers = new Headers(requestConfig?.headers);
      const response = yield* HttpClient.execute(
        HttpClientRequest.post(appUrl(requestConfig?.api ?? api)).pipe(
          HttpClientRequest.setHeaders(headers),
          HttpClientRequest.bodyText(
            JSON.stringify(requestConfig?.body ?? { messages: options.messages, ...options.body }),
            headers.get("content-type") ?? undefined,
          ),
        ),
      ).pipe(Effect.provideService(FetchHttpClient.RequestInit, { credentials: requestConfig?.credentials }));

      if (response.status < 200 || response.status >= 300) {
        return yield* new AgentStartFailed({ message: `Failed to start agent: ${response.status} ${yield* response.text}` });
      }
      const runId = response.headers[TRIGGER_RUN_ID_HEADER];
      if (!runId) {
        return yield* new AgentStartFailed({
          message: `Trigger.dev run ID not found in the "${TRIGGER_RUN_ID_HEADER}" response header`,
        });
      }

      if (onSend) {
        const started = new Response(null, { status: response.status, headers: new Headers(response.headers) });
        yield* callback(() => onSend(started, options));
      }
      return runStream(runId);
    });
  }

  /** The run's chunks from `startIndex`, reconnecting through failures; `onChatEnd` follows its `finish`. */
  private runStream(options: ReconnectToStreamOptions & ChatRequestOptions, runId?: string) {
    const { api, prepareReconnectToStreamRequest: prepare, onChatEnd: onEnd } = this.options;
    const { maxConsecutiveErrors, reconnectDelayInMs } = this;
    return Stream.unwrap(Effect.gen(function* () {
      const defaultApi = `${api}/${encodeURIComponent(runId ?? options.chatId)}/stream`;
      const requestConfig = prepare
        ? yield* callback(() => prepare({
            id: options.chatId,
            requestMetadata: options.metadata,
            body: undefined,
            credentials: undefined,
            headers: undefined,
            api: defaultApi,
          }))
        : undefined;
      const baseUrl = requestConfig?.api ?? defaultApi;
      const progress = yield* Ref.make({ chunkIndex: Math.max(0, options.startIndex ?? 0), finished: false });

      const chunks = runChunks({
        request: (startIndex) => {
          const url = appUrl(baseUrl);
          url.searchParams.set("startIndex", String(startIndex));
          return HttpClient.execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(new Headers(requestConfig?.headers)))).pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { credentials: requestConfig?.credentials }),
          );
        },
        startIndex: options.startIndex,
        maxConsecutiveErrors,
        reconnectDelay: reconnectDelayInMs,
      }).pipe(
        // Fail with the reason, so the AI SDK reports why the stream stopped.
        Stream.mapError((error) => error.reason),
        Stream.tap((chunk) => Ref.update(progress, ({ chunkIndex, finished }) => ({
          chunkIndex: chunkIndex + 1,
          finished: finished || chunk.type === "finish",
        }))),
      );

      return onEnd
        ? chunks.pipe(Stream.onEnd(Effect.flatMap(Ref.get(progress), ({ chunkIndex, finished }) =>
            finished ? callback(() => onEnd({ chatId: options.chatId, chunkIndex })) : Effect.void)))
        : chunks;
    }));
  }
}
