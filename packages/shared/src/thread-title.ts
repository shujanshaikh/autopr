/** The title route rejects messages longer than this. */
export const MAX_THREAD_TITLE_MESSAGE_LENGTH = 8_000;

export const MAX_THREAD_TITLE_ATTEMPTS = 3;

export function threadTitleRetryDelayMs(attempt: number) {
  return attempt === 0 ? 750 : Math.min(8_000, 1_500 * 2 ** (attempt - 1));
}

type TitleSourceMessage = { role: string; parts: readonly unknown[] };

function textOf(part: unknown) {
  return typeof part === "object" && part !== null && "type" in part && part.type === "text"
    && "text" in part && typeof part.text === "string"
    ? part.text.trim()
    : "";
}

function isFilePart(part: unknown) {
  return typeof part === "object" && part !== null && "type" in part && part.type === "file";
}

/** The prompt a thread title is generated from: the first user message with text or an image. */
export function firstUserMessageForTitle(messages: readonly TitleSourceMessage[]) {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = message.parts.map(textOf).filter(Boolean).join("\n");
    if (text) return text.slice(0, MAX_THREAD_TITLE_MESSAGE_LENGTH);
    if (message.parts.some(isFilePart)) return "Review the attached image";
  }
  return undefined;
}
