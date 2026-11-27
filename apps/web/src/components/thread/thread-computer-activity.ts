import { getToolName, isToolUIPart, type UIMessage } from "ai";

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
