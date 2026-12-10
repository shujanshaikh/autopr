import { threadApi } from "@autopr/shared/web-api";
import type { UIMessage } from "ai";
import { useEffect, useState } from "react";

const RENDER_EVERY_MS = 50;

export function subAgentStreamApi(projectId: string, threadId: string, runId: string, toolCallId: string) {
  return threadApi(projectId, threadId, `/agent/${encodeURIComponent(runId)}/sub-agents/${encodeURIComponent(toolCallId)}`);
}

export function useSubAgentLiveParts(api: string | undefined): UIMessage["parts"] | undefined {
  const [live, setLive] = useState<{ api: string; parts: UIMessage["parts"] }>();

  useEffect(() => {
    if (!api) return;
    const abort = new AbortController();
    let latest: UIMessage["parts"] | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const render = () => {
      timer = undefined;
      if (!abort.signal.aborted) setLive({ api, parts: latest ?? [] });
    };

    void (async () => {
      try {
        const { readSubAgentMessages } = await import("#/lib/sub-agent-stream-reader");
        if (abort.signal.aborted) return;
        for await (const message of readSubAgentMessages(api, abort.signal)) {
          latest = [...message.parts];
          timer ??= setTimeout(render, RENDER_EVERY_MS);
        }
        clearTimeout(timer);
        render();
      } catch (error) {
        if (!abort.signal.aborted) console.error("Could not stream the sub-agent's activity", error);
      }
    })();

    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api]);

  return live && live.api === api ? live.parts : undefined;
}
