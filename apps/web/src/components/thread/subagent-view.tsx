import { api } from "@autopr/backend/convex/_generated/api";
import { subagentLabel } from "@autopr/shared/subagent";
import { Button } from "@autopr/ui/components/button";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery } from "convex/react";
import { ExternalLink, GitBranch, GitPullRequest, Network } from "lucide-react";
import { useState } from "react";

import { SideThreadView } from "./side-thread-view";
import { SubagentStatusMark, subagentStatusLabel, type ThreadSubagent, type ThreadSubagentLink } from "./thread-subagents";

function placementLabel(subagent: ThreadSubagent) {
  if (!subagent.placement) return "Not placed yet";
  if (subagent.placement === "shared") return "Shares the parent's machine";
  return "Own machine";
}

function SubagentDraftEditor({ threadId, savedPrompt }: { threadId: string; savedPrompt: string }) {
  const revise = useMutation(api.subagents.revise);
  const [editing, setEditing] = useState(false);
  const [prompt, setPrompt] = useState(savedPrompt);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);

  const save = () => {
    setSaving(true);
    setError(undefined);
    revise({ threadId, prompt }).then(
      () => setEditing(false),
      (cause: unknown) => setError(cause instanceof Error ? cause.message : "Could not save the draft."),
    ).finally(() => setSaving(false));
  };

  return (
    <div className="minimal-scrollbar min-h-0 flex-1 overflow-y-auto px-4 py-4">
      <p className="mb-3 text-[12.5px] text-muted-foreground">
        This subagent is a draft. It does nothing until the parent starts it.
      </p>
      {editing ? (
        <div className="flex flex-col gap-2">
          <textarea
            aria-label="Subagent prompt"
            className="min-h-64 w-full resize-y rounded-[var(--radius-lg)] border border-border/70 bg-background px-3 py-2.5 font-mono text-[12.5px] leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
          />
          {error ? <p className="text-[12px] text-destructive">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => { setPrompt(savedPrompt); setEditing(false); }}>Cancel</Button>
            <Button type="button" size="sm" disabled={saving || !prompt.trim()} onClick={save}>Save draft</Button>
          </div>
        </div>
      ) : (
        <div className="rounded-[var(--radius-lg)] border border-border/70 bg-muted/20">
          <pre className="whitespace-pre-wrap px-3.5 py-3 font-sans text-[13.5px] leading-[1.65] text-foreground [overflow-wrap:anywhere]">{savedPrompt}</pre>
          <div className="flex justify-end border-t border-border/50 px-2 py-1.5">
            <Button type="button" variant="ghost" size="sm" onClick={() => { setPrompt(savedPrompt); setEditing(true); }}>Edit prompt</Button>
          </div>
        </div>
      )}
    </div>
  );
}

function SubagentDraft({ threadId }: { threadId: string }) {
  const savedPrompt = useQuery(api.subagents.getDraftPrompt, { threadId });
  if (savedPrompt === undefined || savedPrompt === null) return null;
  return <SubagentDraftEditor key={savedPrompt} threadId={threadId} savedPrompt={savedPrompt} />;
}

export function SubagentView({
  projectId,
  subagent,
  link,
}: {
  projectId: string;
  subagent: ThreadSubagent | null | undefined;
  link: ThreadSubagentLink;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-[12.5px]">
        <Network className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="shrink-0 font-medium text-foreground">{subagentLabel(link.path)}</span>
        {subagent ? (
          <>
            <span className="inline-flex shrink-0 items-center gap-1.5 text-muted-foreground">
              <SubagentStatusMark status={subagent.status} />
              {subagentStatusLabel(subagent.status)}
            </span>
            <span className="min-w-0 truncate text-muted-foreground/70" title={subagent.branch}>
              {subagent.placement === "fresh" && subagent.branch ? (
                <span className="inline-flex items-center gap-1">
                  <GitBranch className="size-3" aria-hidden="true" />
                  {subagent.branch}
                </span>
              ) : placementLabel(subagent)}
            </span>
          </>
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {subagent?.pullRequest?.url ? (
            <a
              href={subagent.pullRequest.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 tabular-nums text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <GitPullRequest className="size-3.5" aria-hidden="true" />
              #{subagent.pullRequest.number}
            </a>
          ) : null}
          <Link
            to="/project/$projectId/thread/$threadId"
            params={{ projectId, threadId: link.threadId }}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground"
            aria-label={`Open ${subagentLabel(link.path)} as a full thread`}
            title="Open as a full thread"
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </Link>
        </span>
      </div>
      {subagent === null ? (
        <p className="p-5 text-sm text-muted-foreground">This subagent no longer exists.</p>
      ) : subagent === undefined ? null : subagent.status === "draft" ? (
        <SubagentDraft key={subagent.threadId} threadId={subagent.threadId} />
      ) : (
        <SideThreadView projectId={projectId} threadId={link.threadId} missing="This subagent no longer exists." />
      )}
    </div>
  );
}
