import { api } from "@autopr/backend/convex/_generated/api";
import { assistantBlobKey, assistantBlobRequest, missingAssistantBlobs } from "@autopr/shared/assistant-blob";
import type { UIMessage } from "ai";
import { useAction, useQuery } from "convex/react";
import { useEffect, useMemo, useState } from "react";

export function useThreadData(projectId: string, threadId: string) {
  const project = useQuery(api.projects.get, { projectId });
  const thread = useQuery(api.threads.get, { threadId });
  const earlier = useQuery(api.messages.listEarlierTurns, { threadId });
  const latest = useQuery(api.messages.listLatestTurn, { threadId });
  const stored = useMemo(() => earlier && latest ? [...earlier, ...latest] : undefined, [earlier, latest]);
  const hydrate = useAction(api.messages.hydrateAssistantParts);
  const [hydrated, setHydrated] = useState<Record<string, UIMessage["parts"]>>({});
  const [hydrationError, setHydrationError] = useState<string | null>(null);

  const missing = useMemo(() => missingAssistantBlobs(stored ?? [], hydrated), [hydrated, stored]);

  useEffect(() => {
    if (missing.length === 0) return;
    let active = true;
    void hydrate({ threadId, blobs: missing })
      .then((results) => {
        if (!active) return;
        setHydrated((current) => {
          const next = { ...current };
          for (const result of results) {
            next[assistantBlobKey(result)] = result.parts;
          }
          return next;
        });
        setHydrationError(null);
      })
      .catch((error) => {
        if (active) {
          setHydrationError(error instanceof Error ? error.message : "Messages could not be loaded.");
        }
      });
    return () => {
      active = false;
    };
  }, [hydrate, missing, threadId]);

  const messages = useMemo(() => (stored ?? []).map((message) => {
    const blob = assistantBlobRequest(message);
    const parts: UIMessage["parts"] = message.parts;
    return { ...message, parts: blob ? hydrated[assistantBlobKey(blob)] ?? parts : parts };
  }), [hydrated, stored]);

  return {
    project,
    thread,
    messages,
    hydrationError,
    loading: project === undefined || thread === undefined || stored === undefined,
  };
}
