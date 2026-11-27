import { iterableToReadableStream, readRunChunks, TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream";
import {
  type ChatRequestOptions,
  type ChatTransport,
  type PrepareReconnectToStreamRequest,
  type PrepareSendMessagesRequest,
  type UIMessage,
  type UIMessageChunk,
} from "ai";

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
  private readonly fetch: typeof fetch;
  private readonly maxConsecutiveErrors: number;
  private readonly reconnectDelayInMs: number;

  constructor(private readonly options: TriggerChatTransportOptions<UI_MESSAGE>) {
    this.fetch = options.fetch ?? fetch.bind(globalThis);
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
    return iterableToReadableStream(this.sendMessagesIterator(options), options.abortSignal);
  }

  private async *sendMessagesIterator(
    options: SendMessagesOptions<UI_MESSAGE> & ChatRequestOptions,
  ): AsyncGenerator<UIMessageChunk> {
    const requestConfig = this.options.prepareSendMessagesRequest
      ? await this.options.prepareSendMessagesRequest({
          id: options.chatId,
          messages: options.messages,
          requestMetadata: options.metadata,
          body: options.body,
          credentials: undefined,
          headers: options.headers,
          api: this.options.api,
          trigger: options.trigger,
          messageId: options.messageId,
        })
      : undefined;
    const response = await this.fetch(requestConfig?.api ?? this.options.api, {
      method: "POST",
      body: JSON.stringify(requestConfig?.body ?? { messages: options.messages, ...options.body }),
      headers: requestConfig?.headers,
      credentials: requestConfig?.credentials,
      signal: options.abortSignal,
    });

    if (!response.ok) {
      throw new Error(`Failed to start agent: ${response.status} ${await response.text()}`);
    }

    const runId = response.headers.get(TRIGGER_RUN_ID_HEADER);
    if (!runId) {
      throw new Error(`Trigger.dev run ID not found in the "${TRIGGER_RUN_ID_HEADER}" response header`);
    }

    await this.options.onChatSendMessage?.(response, options);
    yield* this.reconnectToStreamIterator(options, runId);
  }

  async reconnectToStream(
    options: ReconnectToStreamOptions & ChatRequestOptions,
  ): Promise<ReadableStream<UIMessageChunk> | null> {
    return iterableToReadableStream(this.reconnectToStreamIterator(options), options.abortSignal);
  }

  private async *reconnectToStreamIterator(
    options: ReconnectToStreamOptions & ChatRequestOptions,
    runId?: string,
  ): AsyncGenerator<UIMessageChunk> {
    const defaultApi = `${this.options.api}/${encodeURIComponent(runId ?? options.chatId)}/stream`;
    const requestConfig = this.options.prepareReconnectToStreamRequest
      ? await this.options.prepareReconnectToStreamRequest({
          id: options.chatId,
          requestMetadata: options.metadata,
          body: undefined,
          credentials: undefined,
          headers: undefined,
          api: defaultApi,
        })
      : undefined;
    const baseUrl = requestConfig?.api ?? defaultApi;
    const result = yield* readRunChunks({
      request: (startIndex) => {
        const url = new URL(baseUrl, globalThis.location?.origin ?? "http://localhost");
        url.searchParams.set("startIndex", String(startIndex));
        return this.fetch(url, {
          headers: requestConfig?.headers,
          credentials: requestConfig?.credentials,
          signal: options.abortSignal,
        });
      },
      signal: options.abortSignal,
      startIndex: options.startIndex,
      maxConsecutiveErrors: this.maxConsecutiveErrors,
      reconnectDelayInMs: this.reconnectDelayInMs,
    });

    if (result.finished) {
      await this.options.onChatEnd?.({ chatId: options.chatId, chunkIndex: result.chunkIndex });
    }
  }
}
