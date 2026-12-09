import { api } from "@autopr/backend/convex/_generated/api";
import { activeRun } from "@autopr/shared/thread-run";
import type { UIMessage } from "ai";
import { useQuery } from "convex/react";
import { useMemo } from "react";

import { subAgentStreamApi, useSubAgentLiveParts } from "#/lib/sub-agent-stream";
import { ThreadMessages } from "./thread-messages";
import type { ThreadSubAgentLink } from "./thread-sub-agent-activity";

const ignore = () => {};
const noFiles: never[] = [];

type SubAgentStatus = "running" | "completed" | "failed" | "stopped";

const STATUS_LABEL: Record<SubAgentStatus, string> = {
  running: "working",
  completed: "done",
  failed: "failed",
  stopped: "stopped",
};

export function SubAgentView({
  projectId,
  threadId,
  subAgent,
}: {
  projectId: string;
  threadId: string;
  subAgent: ThreadSubAgentLink;
}) {
  const thread = useQuery(api.threads.get, { threadId });
  const saved = useQuery(api.subAgents.get, { threadId, toolCallId: subAgent.toolCallId });
  const run = thread ? activeRun(thread) : undefined;
  const settled = saved?.status === "completed" || saved?.status === "failed";
  const ownRun = run && !run.stopped && saved?.status === "running" && saved.runId === run.runId ? run.runId : undefined;
  const live = useSubAgentLiveParts(ownRun ? subAgentStreamApi(projectId, threadId, ownRun, subAgent.toolCallId) : undefined);
  const parts = live && live.length > 0 ? live : saved?.parts ?? [];
  const startingInRun = !saved && run && !run.stopped && run.runId === subAgent.runId && run.assistantMessageId === subAgent.assistantMessageId;
  const status: SubAgentStatus = settled
    ? saved.status
    : ownRun || (startingInRun && subAgent.status === "running")
      ? "running"
      : !saved && subAgent.status === "failed" ? "failed" : "stopped";
  const running = status === "running";
  const unrecorded = saved === null && !run && parts.length === 0;
  const replyId = `${subAgent.toolCallId}:reply`;
  const messages = useMemo<UIMessage[]>(() => [
    { id: `${subAgent.toolCallId}:task`, role: "user", parts: [{ type: "text", text: subAgent.prompt || subAgent.description }] },
    ...(parts.length > 0 ? [{ id: replyId, role: "assistant" as const, parts }] : []),
  ], [parts, replyId, subAgent.description, subAgent.prompt, subAgent.toolCallId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col [--chat-gutter:1rem]">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/45 px-4 text-[12px]">
        <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">{subAgent.description}</span>
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground/70">{STATUS_LABEL[status]}</span>
      </div>
      {unrecorded || (saved?.omittedParts && !live) ? (
        <p className="shrink-0 px-4 pt-2 text-center text-[11px] text-muted-foreground/70">
          {unrecorded ? "This sub-agent's work was not recorded." : "Earlier steps were too long to keep."}
        </p>
      ) : null}
      <div className="relative min-h-0 flex-1 overflow-hidden [--composer-dock-height:1rem]">
        <ThreadMessages
          messages={messages}
          ready
          awaitingAgentResponse={running && parts.length === 0}
          activeAssistantMessageId={running ? replyId : undefined}
          onSubmitMessage={ignore}
          diffEntries={noFiles}
          workspaceChangedFiles={noFiles}
          runDetailsOpen
        />
      </div>
    </div>
  );
}
