import { AbstractChat, type ChatState, type UIMessage, type UIMessageChunk } from "ai";

export class ReplyReader extends AbstractChat<UIMessage> {
  constructor(options: {
    readonly messageId: string;
    readonly open: (signal: AbortSignal | undefined) => ReadableStream<UIMessageChunk>;
    readonly onChange: () => void;
  }) {
    const state: ChatState<UIMessage> = {
      status: "ready",
      error: undefined,
      messages: [],
      pushMessage: (message) => {
        state.messages = [message];
        options.onChange();
      },
      popMessage: () => {
        state.messages = [];
      },
      replaceMessage: (_index, message) => state.pushMessage(message),
      snapshot: (value) => value,
    };
    super({
      state,
      generateId: () => options.messageId,
      transport: {
        sendMessages: () => Promise.reject(new Error("A reply can only be read.")),
        reconnectToStream: ({ abortSignal }) => Promise.resolve(options.open(abortSignal)),
      },
    });
  }

  readonly copyMessage = (): UIMessage => {
    const message = this.messages[0]!;
    return { ...message, parts: message.parts.map((part) => ({ ...part })) };
  };
}
