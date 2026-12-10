import { Predicate } from "effect";

export const MAX_THREAD_TITLE_MESSAGE_LENGTH = 8_000;

export const MAX_THREAD_TITLE_ATTEMPTS = 3;

export function threadTitleRetryDelayMs(attempt: number) {
  return attempt === 0 ? 750 : Math.min(8_000, 1_500 * 2 ** (attempt - 1));
}

type TitleSourceMessage = { role: string; parts: readonly unknown[] };

const isFilePart = (part: unknown) => Predicate.isObject(part) && part.type === "file";

const textOf = (part: unknown) =>
  Predicate.isObject(part) && part.type === "text" && Predicate.isString(part.text) ? part.text.trim() : "";

export function firstUserMessageForTitle(messages: readonly TitleSourceMessage[]) {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = message.parts.map(textOf).filter(Boolean).join("\n");
    if (text) return text.slice(0, MAX_THREAD_TITLE_MESSAGE_LENGTH);
    if (message.parts.some(isFilePart)) return "Review the attached image";
  }
  return undefined;
}
