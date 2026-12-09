import type { ChatTransport, UIMessage } from "ai";

export type ChatRuntime = typeof import("#/lib/chat-runtime");

let loadedRuntime: ChatRuntime | undefined;
let runtimeLoad: Promise<ChatRuntime> | undefined;

export function loadedChatRuntime() {
  return loadedRuntime;
}

export function loadChatRuntime() {
  runtimeLoad ??= import("#/lib/chat-runtime").then(
    (runtime) => (loadedRuntime = runtime),
    (error: unknown) => {
      runtimeLoad = undefined;
      throw error;
    },
  );
  return runtimeLoad;
}

export class DeferredChatTransport<UI_MESSAGE extends UIMessage> implements ChatTransport<UI_MESSAGE> {
  private transport: Promise<ChatTransport<UI_MESSAGE>> | undefined;

  constructor(private readonly create: (runtime: ChatRuntime) => ChatTransport<UI_MESSAGE>) {}

  private load() {
    this.transport ??= loadChatRuntime().then(this.create, (error: unknown) => {
      this.transport = undefined;
      throw error;
    });
    return this.transport;
  }

  sendMessages: ChatTransport<UI_MESSAGE>["sendMessages"] = async (options) =>
    (await this.load()).sendMessages(options);

  reconnectToStream: ChatTransport<UI_MESSAGE>["reconnectToStream"] = async (options) =>
    (await this.load()).reconnectToStream(options);
}
