import { api } from "@autopr/backend/convex/_generated/api";
import { activeRun } from "@autopr/shared/thread-run";
import { useQuery } from "convex/react";

import { ThreadDeviceProvider } from "#/components/devices/thread-device";
import Loader from "#/components/loader";
import type { ComposerInsert } from "#/lib/composer-quote";
import { useModelProviders } from "#/lib/model-providers";
import { useThreadMessages } from "#/lib/thread-messages-query";
import { ThreadChat } from "./thread-chat";

const ignore = () => {};

export function SideThreadView({ projectId, threadId, draft, missing = "This side thread no longer exists." }: { projectId: string; threadId: string; draft?: ComposerInsert; missing?: string }) {
  const project = useQuery(api.projects.get, { projectId });
  const thread = useQuery(api.threads.get, { threadId });
  const modelProviders = useModelProviders(true);
  const { initialMessages, lastReplyPersisted, messageLoadError } = useThreadMessages(
    threadId,
    true,
    Boolean(thread && !activeRun(thread)),
  );

  if (thread === null || project === null) {
    return <p className="p-5 text-sm text-muted-foreground">{missing}</p>;
  }
  if (messageLoadError && initialMessages === undefined) {
    return <p className="p-5 text-sm text-muted-foreground">Could not load messages.</p>;
  }
  if (project === undefined || thread === undefined || initialMessages === undefined) {
    return <Loader />;
  }

  return (
    <ThreadDeviceProvider thread={thread}>
      <ThreadChat
        variant="side"
        projectId={projectId}
        threadId={threadId}
        currentRunId={activeRun(thread)?.runId}
        initialMessages={initialMessages}
        lastReplyPersisted={lastReplyPersisted}
        initialProvider={thread.agentProvider}
        initialModel={thread.agentModel}
        initialReasoningEffort={thread.agentReasoningEffort}
        disabled={!modelProviders.connected}
        modelConnectionIssue={modelProviders.issue}
        diffPanelOpen={false}
        onDiffPanelOpenChange={ignore}
        onDiffCountChange={ignore}
        thread={thread}
        gitStatusEnabled={false}
        composerDraft={draft}
      />
    </ThreadDeviceProvider>
  );
}
