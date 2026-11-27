import type { CodexReasoningEffort } from "@autopr/backend/convex/lib/codexModels";
import { Option, Schema } from "effect";
import type { FileUIPart } from "ai";
import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";

type ThreadStartNavigationOptions = {
  projectId: string;
  threadId: string;
  prompt?: string;
  provider?: AgentProvider;
  model?: string;
  reasoningEffort?: CodexReasoningEffort;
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
    // Keep one-time handoff data available to the route without exposing it
    // in the URL or navigating again after the first prompt is consumed.
    mask: {
      ...route,
      search: {},
    },
  };
}

// A first prompt with images is too large for the masked search above, so the
// project page hands it to the thread page through sessionStorage instead.
export type ThreadPromptHandoff = {
  text: string;
  files: FileUIPart[];
};

const threadPromptHandoffKey = (threadId: string) => `thread-prompt-handoff:${threadId}`;

export function writeThreadPromptHandoff(threadId: string, handoff: ThreadPromptHandoff) {
  window.sessionStorage.setItem(threadPromptHandoffKey(threadId), JSON.stringify(handoff));
}

const isHandoffFilePart: (value: unknown) => value is FileUIPart = Schema.is(Schema.Struct({
  type: Schema.Literal("file"),
  url: Schema.String,
  mediaType: Schema.String,
  filename: Schema.optional(Schema.String),
}));

const decodeHandoffJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

export function readThreadPromptHandoff(threadId: string): ThreadPromptHandoff | null {
  if (typeof window === "undefined") {
    return null;
  }

  const raw = window.sessionStorage.getItem(threadPromptHandoffKey(threadId));
  if (!raw) {
    return null;
  }

  const parsed = Option.getOrUndefined(decodeHandoffJson(raw));
  if (!parsed) {
    return null;
  }

  const text = typeof parsed.text === "string" ? parsed.text : "";
  const files = Array.isArray(parsed.files) ? parsed.files.filter(isHandoffFilePart) : [];

  return text.trim() || files.length > 0 ? { text, files } : null;
}

/**
 * Claims the thread's first-prompt submission for this tab and drops the handoff.
 * Returns false when it was already submitted, so a reload does not send it twice.
 */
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
