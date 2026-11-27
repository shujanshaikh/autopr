import { iterableToReadableStream, readRunChunks, type RunStreamStatus } from "@autopr/shared/run-stream";
import { readUIMessageStream, type UIMessage } from "ai";

type ConsumeAgentRunOptions = {
  streamPath: string;
  fetchAuthenticated: (path: string, init: RequestInit) => Promise<Response>;
  signal: AbortSignal;
  initialMessage?: UIMessage;
  onMessage: (message: UIMessage) => void;
  onStatus: (status: RunStreamStatus) => void;
};

/**
 * Consumes the same indexed Trigger.dev UI-message stream used by the web app.
 * The chunk cursor survives short disconnects, so an in-flight response can be
 * resumed without replaying or duplicating output.
 */
export async function consumeAgentRunStream({
  streamPath,
  fetchAuthenticated,
  signal,
  initialMessage,
  onMessage,
  onStatus,
}: ConsumeAgentRunOptions) {
  let latestMessage = initialMessage;
  const separator = streamPath.includes("?") ? "&" : "?";
  const chunks = readRunChunks({
    request: (startIndex) => fetchAuthenticated(
      `${streamPath}${separator}startIndex=${startIndex}`,
      { method: "GET", headers: { Accept: "text/event-stream" }, signal },
    ),
    signal,
    onStatus,
  });

  const reader = readUIMessageStream({
    message: latestMessage,
    stream: iterableToReadableStream(chunks, signal),
    terminateOnError: true,
  }).getReader();
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      latestMessage = result.value;
      onMessage(result.value);
    }
  } finally {
    reader.releaseLock();
  }

  return latestMessage;
}
