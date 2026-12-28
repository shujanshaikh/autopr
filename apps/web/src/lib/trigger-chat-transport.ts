import { MERGED_PARAM, runChunks } from "@autopr/shared/run-stream";
import { TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream-headers";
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
}

interface TriggerChatTransportOptions<UI_MESSAGE extends UIMessage> {
  api: string;
  fetch?: typeof fetch;
  onChatSendMessage?: (
    response: Response,
    options: SendMessagesOptions<UI_MESSAGE>,
  ) => void | Promise<void>;
  onChatEnd?: () => void | Promise<void>;
  reconnectDelayInMs?: number;
  prepareSendMessagesRequest?: PrepareSendMessagesRequest<UI_MESSAGE>;
  prepareReconnectToStreamRequest?: PrepareReconnectToStreamRequest;
}

export class AgentStartFailed extends Schema.TaggedError<AgentStartFailed>()("AgentStartFailed", {
  message: Schema.String,
}) {}

const appUrl = (path: string) => new URL(path, globalThis.location?.origin ?? "http://localhost");

const callback = <A>(evaluate: () => A | PromiseLike<A>) => Effect.promise(async () => await evaluate());

export class TriggerChatTransport<UI_MESSAGE extends UIMessage>
  implements ChatTransport<UI_MESSAGE>
{
  private readonly httpClient: Layer.Layer<HttpClient.HttpClient>;
  private readonly reconnectDelayInMs: number;

  constructor(private readonly options: TriggerChatTransportOptions<UI_MESSAGE>) {
    const fetchImpl = options.fetch ?? fetch.bind(globalThis);
    this.httpClient = FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchImpl)),
      Layer.provide(Layer.succeed(HttpClient.TracerPropagationEnabled, false)),
    );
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

  private runStream(options: ReconnectToStreamOptions & ChatRequestOptions, runId?: string) {
    const { api, prepareReconnectToStreamRequest: prepare, onChatEnd: onEnd } = this.options;
    const { reconnectDelayInMs } = this;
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
      const finished = yield* Ref.make(false);

      const chunks = runChunks({
        request: (startIndex) => {
          const url = appUrl(baseUrl);
          url.searchParams.set("startIndex", String(startIndex));
          url.searchParams.set(MERGED_PARAM, "1");
          return HttpClient.execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(new Headers(requestConfig?.headers)))).pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { credentials: requestConfig?.credentials }),
          );
        },
        reconnectDelay: reconnectDelayInMs,
      }).pipe(
        Stream.mapError((error) => error.reason),
        Stream.tap((chunk) => chunk.type === "finish" ? Ref.set(finished, true) : Effect.void),
      );

      return onEnd
        ? chunks.pipe(Stream.onEnd(Effect.flatMap(Ref.get(finished), (ended) => ended ? callback(() => onEnd()) : Effect.void)))
        : chunks;
    }));
  }
}
