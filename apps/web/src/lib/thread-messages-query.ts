import { api } from "@autopr/backend/convex/_generated/api";
import {
  assistantBlobKey,
  assistantBlobRequest,
  missingAssistantBlobs,
  type AssistantBlobRequest,
} from "@autopr/shared/assistant-blob";
import { useAction, useQuery } from "convex/react";
import { useEffect, useMemo, useReducer, useRef } from "react";

import { toUIMessage, type StoredMessageRow } from "#/lib/chat-messages";

type PartsCache = Record<string, StoredMessageRow["parts"]>;

type MessageLoadState = {
  partsByKey: PartsCache;
  error: Error | null;
};

type MessageLoadAction =
  | { type: "reset" }
  | { type: "clearError" }
  | { type: "loaded"; parts: Array<AssistantBlobRequest & { parts: StoredMessageRow["parts"] }> }
  | { type: "failed"; error: Error };

const EMPTY_STORED_MESSAGES: StoredMessageRow[] = [];
const EMPTY_PARTS_CACHE: PartsCache = {};
const INITIAL_MESSAGE_LOAD_STATE: MessageLoadState = { partsByKey: EMPTY_PARTS_CACHE, error: null };

function messageLoadReducer(state: MessageLoadState, action: MessageLoadAction): MessageLoadState {
  switch (action.type) {
    case "reset":
      if (state.partsByKey === EMPTY_PARTS_CACHE && state.error === null) return state;
      return INITIAL_MESSAGE_LOAD_STATE;
    case "clearError":
      if (state.error === null) return state;
      return { ...state, error: null };
    case "loaded": {
      const partsByKey = { ...state.partsByKey };
      for (const result of action.parts) partsByKey[assistantBlobKey(result)] = result.parts;
      return { partsByKey, error: null };
    }
    case "failed":
      return { ...state, error: action.error };
  }
}

/**
 * Thread messages with R2-stored assistant parts filled in. While new blobs load,
 * `initialMessages` keeps the last complete list so the chat does not flash empty.
 */
export function useThreadMessages(threadId: string, enabled: boolean) {
  const dbMessages = useQuery(api.messages.listByThread, enabled ? { threadId } : "skip");
  const hydrateAssistantParts = useAction(api.messages.hydrateAssistantParts);
  const [{ partsByKey, error }, dispatch] = useReducer(messageLoadReducer, INITIAL_MESSAGE_LOAD_STATE);
  const lastCompleteMessagesRef = useRef<StoredMessageRow[]>(undefined);
  const missingBlobs = useMemo(
    () => missingAssistantBlobs(dbMessages ?? EMPTY_STORED_MESSAGES, partsByKey),
    [dbMessages, partsByKey],
  );
  const completeMessages = useMemo(() => {
    if (dbMessages === undefined || missingBlobs.length > 0) return undefined;
    if (dbMessages.length === 0) return EMPTY_STORED_MESSAGES;

    return dbMessages.map((message: StoredMessageRow) => {
      const blob = assistantBlobRequest(message);
      return blob ? { ...message, parts: partsByKey[assistantBlobKey(blob)] ?? message.parts } : message;
    });
  }, [dbMessages, missingBlobs.length, partsByKey]);
  if (completeMessages !== undefined) {
    lastCompleteMessagesRef.current = completeMessages;
  }

  const displayMessages = completeMessages ?? lastCompleteMessagesRef.current;
  const initialMessages = useMemo(() => displayMessages?.map(toUIMessage), [displayMessages]);

  useEffect(() => {
    if (!enabled || dbMessages === undefined) {
      dispatch({ type: "reset" });
      return;
    }

    dispatch({ type: "clearError" });
    if (missingBlobs.length === 0) return;

    let cancelled = false;
    void hydrateAssistantParts({ threadId, blobs: missingBlobs })
      .then((parts) => {
        if (!cancelled) dispatch({ type: "loaded", parts });
      })
      .catch((error) => {
        if (cancelled) return;
        console.error("Failed to load thread messages", error);
        dispatch({
          type: "failed",
          error: error instanceof Error ? error : new Error("Could not load thread messages."),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [dbMessages, enabled, hydrateAssistantParts, missingBlobs, threadId]);

  return { dbMessages, initialMessages, messageLoadError: error };
}
