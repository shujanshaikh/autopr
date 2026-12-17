import type { ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { Predicate } from "effect";
import type { FileUIPart } from "ai";
import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";

type ThreadStartNavigationOptions = {
  projectId: string;
  threadId: string;
  prompt?: string;
  provider?: AgentProvider;
  model?: string;
  reasoningEffort?: ReasoningEffort;
};

export function buildThreadStartNavigation({
  projectId,
  threadId,
  prompt,
  provider,
  model,
  reasoningEffort,
}: ThreadStartNavigationOptions) {
  const route = {
    to: "/project/$projectId/thread/$threadId" as const,
    params: { projectId, threadId },
  };

  return {
    ...route,
    search: {
      ...(prompt ? { prompt } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
    mask: {
      ...route,
      search: {},
    },
  };
}

export type ThreadPromptHandoff = {
  text: string;
  files: FileUIPart[];
};

const threadPromptHandoffKey = (threadId: string) => `thread-prompt-handoff:${threadId}`;

export function writeThreadPromptHandoff(threadId: string, handoff: ThreadPromptHandoff) {
  window.sessionStorage.setItem(threadPromptHandoffKey(threadId), JSON.stringify(handoff));
}

const isHandoffFilePart = (value: unknown): value is FileUIPart =>
  Predicate.isObject(value)
  && value.type === "file"
  && Predicate.isString(value.url)
  && Predicate.isString(value.mediaType)
  && (value.filename === undefined || Predicate.isString(value.filename));

export function readThreadPromptHandoff(threadId: string): ThreadPromptHandoff | null {
  if (typeof window === "undefined") {
    return null;
  }

  const raw = window.sessionStorage.getItem(threadPromptHandoffKey(threadId));
  if (!raw) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Predicate.isObject(parsed)) {
    return null;
  }

  const text = typeof parsed.text === "string" ? parsed.text : "";
  const files = Array.isArray(parsed.files) ? parsed.files.filter(isHandoffFilePart) : [];

  return text.trim() || files.length > 0 ? { text, files } : null;
}

export function consumeThreadPromptHandoff(
  threadId: string,
  handoff: ThreadPromptHandoff | null,
  fallbackPrompt: string,
): boolean {
  const key = threadPromptHandoffKey(threadId);
  const submittedKey = handoff ? `${key}:submitted` : `${key}:${fallbackPrompt}`;
  if (window.sessionStorage.getItem(submittedKey) === "submitted") {
    return false;
  }

  window.sessionStorage.setItem(submittedKey, "submitted");
  if (handoff) {
    window.sessionStorage.removeItem(key);
  }
  return true;
}

export function releaseThreadPromptHandoff(
  threadId: string,
  handoff: ThreadPromptHandoff | null,
  fallbackPrompt: string,
) {
  const key = threadPromptHandoffKey(threadId);
  window.sessionStorage.removeItem(handoff ? `${key}:submitted` : `${key}:${fallbackPrompt}`);
  if (handoff) writeThreadPromptHandoff(threadId, handoff);
}
