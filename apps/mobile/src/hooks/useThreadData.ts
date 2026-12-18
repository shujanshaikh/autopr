import { api } from "@autopr/backend/convex/_generated/api";
import { assembleAssistantParts, missingAssistantPieces } from "@autopr/shared/assistant-pieces";
import { useQueries } from "@tanstack/react-query";
import type { UIMessage } from "ai";
import { useAction, useQuery } from "convex/react";
import { useMemo } from "react";

import { combineThreadPieces, threadPieceQueries } from "../lib/threadPieces";

export function useThreadData(projectId: string, threadId: string) {
  const project = useQuery(api.projects.get, { projectId });
  const thread = useQuery(api.threads.get, { threadId });
  const earlier = useQuery(api.messages.listEarlierTurns, { threadId });
  const latest = useQuery(api.messages.listLatestTurn, { threadId });
  const stored = useMemo(() => earlier && latest ? [...earlier, ...latest] : undefined, [earlier, latest]);
  const hydrate = useAction(api.messages.hydrateAssistantParts);
  const queries = useMemo(
    () => threadPieceQueries(threadId, missingAssistantPieces(stored ?? [], {}), hydrate),
    [hydrate, stored, threadId],
  );
  const { hydrated, hydrationError } = useQueries({ queries, combine: combineThreadPieces });

  const messages = useMemo(() => (stored ?? []).map((message) => {
    const parts: UIMessage["parts"] = message.parts;
    return { ...message, parts: assembleAssistantParts({ ...message, parts }, hydrated) ?? [] };
  }), [hydrated, stored]);

  return {
    project,
    thread,
    messages,
    hydrationError,
    loading: project === undefined || thread === undefined || stored === undefined,
  };
}
