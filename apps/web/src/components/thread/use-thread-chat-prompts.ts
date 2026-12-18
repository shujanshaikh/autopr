import type { UseChatHelpers } from "@ai-sdk/react";
import type { ChatStatus, UIMessage } from "ai";
import {
  type Dispatch,
  type FormEvent,
  type RefObject,
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { PromptInputMessage } from "#/components/ai-elements/prompt-input";
import type { PromptImageUploadManager } from "#/components/thread/prompt-image-uploads";
import type { QueuedPrompt } from "#/components/thread/thread-queued-messages";
import { appendDiffPromptContexts, type DiffPromptContext } from "#/lib/thread-diff";
import { reloadForStaleChunk, staleChunkReloadPending } from "#/lib/stale-chunk-reload";
import {
  consumeThreadPromptHandoff,
  readThreadPromptHandoff,
  releaseThreadPromptHandoff,
} from "#/lib/thread-start-navigation";
import { useLatestRef } from "#/lib/use-latest-ref";

type PromptSendResult = "sent" | "failed" | "superseded";

type SendPrompt = (
  text: string,
  files: PromptInputMessage["files"],
  contexts: DiffPromptContext[],
  accept?: () => boolean,
) => Promise<PromptSendResult>;

function isInterruptSubmit(event: FormEvent<HTMLFormElement>) {
  const submitter = (event.nativeEvent as SubmitEvent).submitter;
  return submitter instanceof HTMLElement && submitter.dataset.composerIntent === "interrupt";
}

function initialPromptMessage(
  handoff: ReturnType<typeof readThreadPromptHandoff>,
  fallbackPrompt: string,
): string | PromptInputMessage {
  return handoff
    ? handoff.files.length > 0
      ? { text: handoff.text, files: handoff.files }
      : handoff.text
    : fallbackPrompt;
}

export function useDiffPromptContexts() {
  const [diffPromptContexts, setDiffPromptContexts] = useState<DiffPromptContext[]>([]);
  const addDiffPromptContext = useCallback((context: DiffPromptContext) => {
    setDiffPromptContexts((current) => current.some((item) => item.id === context.id)
      ? current
      : [...current, context]);
  }, []);
  const removeDiffPromptContext = useCallback((id: string) => {
    setDiffPromptContexts((current) => current.filter((context) => context.id !== id));
  }, []);

  return { diffPromptContexts, setDiffPromptContexts, addDiffPromptContext, removeDiffPromptContext };
}

export function usePromptSender({
  disabled,
  serverStreaming,
  status,
  imageUploads,
  clearError,
  sendMessage,
  startNewRun,
  pendingStopRef,
  diffPromptContexts,
  setDiffPromptContexts,
}: {
  disabled: boolean;
  serverStreaming: boolean;
  status: ChatStatus;
  imageUploads: PromptImageUploadManager;
  clearError: UseChatHelpers<UIMessage>["clearError"];
  sendMessage: UseChatHelpers<UIMessage>["sendMessage"];
  startNewRun: (timestamp: number) => void;
  pendingStopRef: RefObject<Promise<void> | null>;
  diffPromptContexts: DiffPromptContext[];
  setDiffPromptContexts: Dispatch<SetStateAction<DiffPromptContext[]>>;
}) {
  const sendingPromptRef = useRef(false);
  const [sendingPrompt, setSendingPrompt] = useState(false);

  const preparePrompt = useCallback(async (
    nextMessage: string,
    files: PromptInputMessage["files"],
    accept: () => boolean,
  ): Promise<PromptSendResult> => {
    if ((!nextMessage && files.length === 0) || disabled || serverStreaming) {
      return "failed";
    }

    if (pendingStopRef.current) {
      await pendingStopRef.current;
    }

    if (status !== "ready" && status !== "error") {
      return "failed";
    }

    const hasFiles = files.length > 0;

    const uploadedFiles = hasFiles ? await imageUploads.resolveMessageImages(files) : [];

    if (uploadedFiles.length === 0 && !nextMessage) {
      return "failed";
    }

    if (!accept()) {
      return "superseded";
    }

    clearError();
    startNewRun(Date.now());
    if (uploadedFiles.length === 0) {
      await sendMessage({ text: nextMessage });
    } else if (nextMessage) {
      await sendMessage({ text: nextMessage, files: uploadedFiles });
    } else {
      await sendMessage({ files: uploadedFiles });
    }
    return "sent";
  }, [clearError, disabled, imageUploads, sendMessage, serverStreaming, startNewRun, status]);

  const sendPrompt = useCallback<SendPrompt>(async (
    text,
    files,
    contexts,
    accept = () => true,
  ) => {
    if (sendingPromptRef.current) return "failed";
    sendingPromptRef.current = true;
    setSendingPrompt(true);
    let accepted = false;

    try {
      return await preparePrompt(appendDiffPromptContexts(text, contexts), files, () => {
        if (!accept()) return false;
        accepted = true;
        const sentContexts = new Set(contexts);
        setDiffPromptContexts((current) => current.filter((context) => !sentContexts.has(context)));
        return true;
      });
    } catch (sendError) {
      if (accepted) throw sendError;
      return "failed";
    } finally {
      sendingPromptRef.current = false;
      setSendingPrompt(false);
    }
  }, [preparePrompt]);

  const submitMessage = useCallback(async (message: string | PromptInputMessage) => {
    const text = typeof message === "string" ? message : message.text;
    const files = typeof message === "string" ? [] : message.files;
    await sendPrompt(text, files, diffPromptContexts);
  }, [diffPromptContexts, sendPrompt]);

  return { sendPrompt, sendingPrompt, submitMessage };
}

export function usePromptQueue({
  queuedPrompts,
  setQueuedPrompts,
  diffPromptContexts,
  setDiffPromptContexts,
  sendPrompt,
  stopGeneration,
  clearError,
  status,
  busy,
  serverStreaming,
  runActive,
  disabled,
}: {
  queuedPrompts: QueuedPrompt[];
  setQueuedPrompts: Dispatch<SetStateAction<QueuedPrompt[]>>;
  diffPromptContexts: DiffPromptContext[];
  setDiffPromptContexts: Dispatch<SetStateAction<DiffPromptContext[]>>;
  sendPrompt: SendPrompt;
  stopGeneration: () => void;
  clearError: UseChatHelpers<UIMessage>["clearError"];
  status: ChatStatus;
  busy: boolean;
  serverStreaming: boolean;
  runActive: boolean;
  disabled: boolean;
}) {
  const [pausedPromptId, setPausedPromptId] = useState<string>();
  const queuedPromptsRef = useLatestRef(queuedPrompts);
  const serverStreamingRef = useLatestRef(serverStreaming);

  const handleComposerSubmit = useCallback((message: PromptInputMessage, event: FormEvent<HTMLFormElement>) => {
    if (!message.text.trim() && message.files.length === 0 && diffPromptContexts.length === 0) {
      return;
    }

    const interrupt = isInterruptSubmit(event);
    const prompt = { id: crypto.randomUUID(), text: message.text, files: message.files, contexts: diffPromptContexts };
    setQueuedPrompts((current) => interrupt ? [prompt, ...current] : [...current, prompt]);
    setDiffPromptContexts([]);
    setPausedPromptId(undefined);
    if (interrupt && (busy || serverStreaming)) stopGeneration();
    if (status === "error" && !busy) clearError();
  }, [busy, clearError, diffPromptContexts, serverStreaming, setQueuedPrompts, status, stopGeneration]);

  const removeQueuedPrompt = useCallback((id: string) => {
    setQueuedPrompts((current) => current.filter((prompt) => prompt.id !== id));
  }, [setQueuedPrompts]);

  const editQueuedPrompt = useCallback((prompt: QueuedPrompt) => {
    setDiffPromptContexts((current) => [
      ...prompt.contexts,
      ...current.filter((context) => !prompt.contexts.some((restored) => restored.id === context.id)),
    ]);
    removeQueuedPrompt(prompt.id);
  }, [removeQueuedPrompt]);

  const holdPrompt = useCallback((prompt: QueuedPrompt) => {
    setQueuedPrompts((current) => current.some((item) => item.id === prompt.id) ? current : [prompt, ...current]);
    setPausedPromptId(prompt.id);
  }, [setQueuedPrompts]);

  const dispatchQueuedPrompt = useCallback(async (prompt: QueuedPrompt) => {
    const result = await sendPrompt(prompt.text, prompt.files, prompt.contexts, () => {
      if (serverStreamingRef.current || queuedPromptsRef.current[0]?.id !== prompt.id) return false;
      removeQueuedPrompt(prompt.id);
      return true;
    }).catch(() => "failed" as const);
    if (result === "failed") holdPrompt(prompt);
  }, [holdPrompt, removeQueuedPrompt, sendPrompt]);

  const sendQueuedPromptNow = useCallback((id: string) => {
    const prompt = queuedPrompts.find((item) => item.id === id);
    if (!prompt) return;

    setPausedPromptId(undefined);
    setQueuedPrompts((current) => [prompt, ...current.filter((item) => item.id !== id)]);
    if (busy || serverStreaming) {
      stopGeneration();
    } else if (status === "error") {
      clearError();
    }
  }, [busy, clearError, queuedPrompts, serverStreaming, setQueuedPrompts, status, stopGeneration]);

  const nextQueuedPrompt = queuedPrompts[0];
  useLayoutEffect(() => {
    if (status !== "ready" || runActive || disabled || !nextQueuedPrompt || nextQueuedPrompt.id === pausedPromptId) return;
    void dispatchQueuedPrompt(nextQueuedPrompt);
  }, [disabled, dispatchQueuedPrompt, nextQueuedPrompt, pausedPromptId, runActive, status]);

  return { pausedPromptId, handleComposerSubmit, holdPrompt, removeQueuedPrompt, editQueuedPrompt, sendQueuedPromptNow };
}

export function useInitialPromptAutoSubmit({
  threadId,
  initialPrompt,
  ready,
  messageCount,
  submitMessage,
  holdPrompt,
}: {
  threadId: string;
  initialPrompt?: string;
  ready: boolean;
  messageCount: number;
  submitMessage: (message: string | PromptInputMessage) => Promise<void>;
  holdPrompt: (prompt: QueuedPrompt) => void;
}) {
  const hasAutoSubmittedInitialPromptRef = useRef(false);

  useLayoutEffect(() => {
    if (hasAutoSubmittedInitialPromptRef.current || !ready) {
      return;
    }

    const handoff = readThreadPromptHandoff(threadId);
    const fallbackPrompt = initialPrompt ?? "";

    if (!handoff && !fallbackPrompt) {
      return;
    }

    if (messageCount > 0) {
      hasAutoSubmittedInitialPromptRef.current = true;
      return;
    }

    hasAutoSubmittedInitialPromptRef.current = true;
    if (!consumeThreadPromptHandoff(threadId, handoff, fallbackPrompt)) {
      return;
    }

    const message = initialPromptMessage(handoff, fallbackPrompt);
    submitMessage(message).catch((error: unknown) => {
      if (handoff) reloadForStaleChunk(error);
      if (staleChunkReloadPending()) {
        releaseThreadPromptHandoff(threadId, handoff, fallbackPrompt);
        return;
      }
      const { text, files } = typeof message === "string" ? { text: message, files: [] } : message;
      holdPrompt({ id: crypto.randomUUID(), text, files, contexts: [] });
    });
  }, [holdPrompt, initialPrompt, messageCount, ready, submitMessage, threadId]);
}
