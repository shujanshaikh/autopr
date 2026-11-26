import { getToolName, isToolUIPart, type UIMessage } from "ai";

/** The running assistant turn's id once it has made a computer-use call; the preview opens on it. */
export function activeThreadComputerActivityKey(
  messages: readonly UIMessage[],
  activeAssistantMessageId: string | undefined,
): string | undefined {
  if (!activeAssistantMessageId) return undefined;

  const message = messages.findLast((candidate) => candidate.id === activeAssistantMessageId);
  return message?.role === "assistant"
    && message.parts.some((part) => isToolUIPart(part) && getToolName(part) === "computer")
    ? message.id
    : undefined;
}
