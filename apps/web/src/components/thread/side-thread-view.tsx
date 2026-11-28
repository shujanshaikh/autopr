import { api } from "@autopr/backend/convex/_generated/api";
import { useQuery } from "convex/react";

import Loader from "#/components/loader";
import { useModelProviders } from "#/lib/model-providers";
import { useThreadMessages } from "#/lib/thread-messages-query";
import { ThreadChat } from "./thread-chat";

const ignore = () => {};

export function SideThreadView({ projectId, threadId }: { projectId: string; threadId: string }) {
  const project = useQuery(api.projects.get, { projectId });
  const thread = useQuery(api.threads.get, { threadId });
  const modelProviders = useModelProviders(true);
  const { initialMessages, lastReplyPersisted, messageLoadError } = useThreadMessages(
    threadId,
    true,
    Boolean(thread && !thread.currentRunId),
  );

  if (thread === null || project === null) {
    return <p className="p-5 text-sm text-muted-foreground">This side thread no longer exists.</p>;
  }
  if (messageLoadError && initialMessages === undefined) {
    return <p className="p-5 text-sm text-muted-foreground">Could not load side thread messages.</p>;
  }
  if (project === undefined || thread === undefined || initialMessages === undefined) {
    return <Loader />;
  }

  return (
    <ThreadChat
      variant="side"
      projectId={projectId}
      threadId={threadId}
      currentRunId={thread.currentRunId}
      initialMessages={initialMessages}
      lastReplyPersisted={lastReplyPersisted}
      initialProvider={thread.agentProvider}
      initialModel={thread.agentModel}
      initialReasoningEffort={thread.agentReasoningEffort}
      disabled={project.sandboxStatus !== "ready" || !modelProviders.connected}
      sandboxProvider={project.sandboxProvider}
      modelConnectionIssue={project.sandboxStatus === "ready" ? modelProviders.issue : undefined}
      diffPanelOpen={false}
      demoRecordingExperimentEnabled={false}
      onDiffPanelOpenChange={ignore}
      onDiffCountChange={ignore}
      thread={thread}
      gitStatusEnabled={false}
    />
  );
}
