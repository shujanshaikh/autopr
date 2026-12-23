import type { UIMessage } from "ai";
import { Predicate } from "effect";

import { isToolUIPart } from "./ui-message-parts";

type Part = UIMessage["parts"][number];

export const COMPACTION_PART = "data-compaction";

const TERMINAL_TOOL_STATES = new Set([
  "output-available",
  "output-denied",
  "output-error",
]);

function partState(part: Part): string | undefined {
  return "state" in part && typeof part.state === "string" ? part.state : undefined;
}

export function hasFinalToolState(part: Part): boolean {
  return TERMINAL_TOOL_STATES.has(partState(part) ?? "") && !("preliminary" in part && part.preliminary === true);
}

function toolCallId(part: Part): string | undefined {
  return "toolCallId" in part && typeof part.toolCallId === "string" ? part.toolCallId : undefined;
}

function isToolPartLike(part: Part) {
  return part.type === "dynamic-tool" || part.type.startsWith("tool-");
}

function isIncompleteToolPart(part: Part) {
  return isToolPartLike(part) && !hasFinalToolState(part);
}

function textPartValue(part: Part | undefined) {
  if (!part || (part.type !== "text" && part.type !== "reasoning")) return undefined;
  return part.text;
}

function isPersistedPartMoreComplete(currentPart: Part | undefined, persistedPart: Part) {
  if (!currentPart) return false;

  const currentState = partState(currentPart);
  const persistedState = partState(persistedPart);
  if (isToolPartLike(persistedPart) && hasFinalToolState(persistedPart) && !hasFinalToolState(currentPart)) {
    return true;
  }

  if (
    (persistedPart.type === "text" || persistedPart.type === "reasoning")
    && persistedState === "done"
    && currentState === "streaming"
  ) {
    return true;
  }

  const currentText = textPartValue(currentPart);
  const persistedText = textPartValue(persistedPart);
  if (
    currentText !== undefined
    && persistedText !== undefined
    && persistedText !== currentText
    && persistedText.length >= currentText.length
    && persistedState !== "streaming"
  ) {
    return true;
  }

  return (
    isToolPartLike(persistedPart)
    && (("output" in persistedPart && !("output" in currentPart))
      || ("errorText" in persistedPart && !("errorText" in currentPart)))
  );
}

export function stripClientProviderMetadata(part: Part): Part {
  if (part.type === "file") {
    if (!("providerMetadata" in part)) return part;
    const metadata = part.providerMetadata;
    if (Predicate.isObject(metadata) && "autopr" in metadata && metadata.autopr !== undefined) {
      if (Object.keys(metadata).length === 1) return part;
      return { ...part, providerMetadata: { autopr: metadata.autopr } };
    }
    const cleaned: Record<string, unknown> = { ...part };
    delete cleaned.providerMetadata;
    return cleaned as Part;
  }
  if (!("providerMetadata" in part) && !("callProviderMetadata" in part)) return part;
  const cleaned: Record<string, unknown> = { ...part };
  delete cleaned.providerMetadata;
  delete cleaned.callProviderMetadata;
  return cleaned as Part;
}

export function mergePersistedAssistantParts(
  currentParts: UIMessage["parts"],
  persistedParts: UIMessage["parts"],
  options: { allowPersistedRemoval?: boolean } = {},
): UIMessage["parts"] {
  if (persistedParts.length === 0) return currentParts;
  if (persistedParts.length > currentParts.length) return persistedParts;

  const currentPartsByToolCallId = new Map<string, Part>();
  for (const part of currentParts) {
    const id = toolCallId(part);
    if (id) currentPartsByToolCallId.set(id, part);
  }

  const persistedIsMoreComplete = persistedParts.some((persistedPart, index) => {
    const id = toolCallId(persistedPart);
    const currentPart = id ? currentPartsByToolCallId.get(id) : currentParts[index];
    return isPersistedPartMoreComplete(currentPart, persistedPart);
  });
  if (persistedIsMoreComplete) return persistedParts;

  if (
    options.allowPersistedRemoval
    && persistedParts.length < currentParts.length
    && currentParts.some(isIncompleteToolPart)
    && !persistedParts.some(isIncompleteToolPart)
  ) {
    return persistedParts;
  }

  return currentParts;
}

function isCompleteToolPart(part: UIMessage["parts"][number]) {
  return isToolUIPart(part) && hasFinalToolState(part);
}

function normalizeStoppedAssistantPart(part: UIMessage["parts"][number]): UIMessage["parts"][number] | null {
  if (isToolUIPart(part)) {
    return isCompleteToolPart(part) ? part : null;
  }

  if ((part.type === "text" || part.type === "reasoning") && "state" in part && part.state === "streaming") {
    return {
      ...part,
      state: "done",
    };
  }

  return part;
}

function trimDanglingStepStarts(parts: UIMessage["parts"]) {
  const trimmed = [...parts];

  while (trimmed.at(-1)?.type === "step-start") {
    trimmed.pop();
  }

  return trimmed;
}

export function sanitizeStoppedAssistantParts(parts: UIMessage["parts"]): UIMessage["parts"] {
  return trimDanglingStepStarts(parts.flatMap((part) => {
    const normalizedPart = normalizeStoppedAssistantPart(part);
    return normalizedPart ? [normalizedPart] : [];
  }));
}
