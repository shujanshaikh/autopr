import { streamText } from "ai";

/**
 * Runs a one-shot generation and returns its trimmed text.
 *
 * The ChatGPT-backed Codex responses endpoint only accepts streaming requests,
 * so a non-streaming `generateText` call is rejected with `400 Bad Request`.
 * Streaming and collecting the text keeps the upstream failure (and its status
 * code) intact for callers that map it onto an HTTP response.
 */
export async function generateCodexText(options: Parameters<typeof streamText>[0]) {
  let streamError: unknown;
  const result = streamText({
    ...options,
    onError: ({ error }) => {
      streamError = error;
    },
  });

  let text = "";
  try {
    text = (await result.text).trim();
  } catch (error) {
    throw streamError ?? error;
  }

  if (text) return text;

  throw streamError ?? new Error("Codex returned no generated metadata.");
}
