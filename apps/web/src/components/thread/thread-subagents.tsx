import { api } from "@autopr/backend/convex/_generated/api";
import { isAgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { isSubagentTool } from "@autopr/shared/agent-contract";
import { subagentLabel, type SubagentReportEntry, type SubagentStatus } from "@autopr/shared/subagent";
import { cn } from "@autopr/ui/lib/utils";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import { ChevronDown, ChevronRight, CornerDownRight, GitPullRequest } from "@autopr/ui/components/icons";
import { type ReactNode, useMemo, useState } from "react";

import { AnthropicLogo } from "#/components/icons/anthropic-logo";
import { OpenAILogo } from "#/components/icons/openai-logo";

export type ThreadSubagent = FunctionReturnType<typeof api.subagents.tree>[number];

export type ThreadSubagentLink = { threadId: string; path: string; title: string };

export type OpenSubagent = (link: ThreadSubagentLink) => void;

const STATUS: Record<SubagentStatus, { label: string; dot: string; text: string }> = {
  draft: { label: "Draft", dot: "border border-muted-foreground/60", text: "text-muted-foreground/70" },
  working: { label: "Working", dot: "bg-amber-500", text: "text-foreground/85" },
  waiting: { label: "Waiting on its subagents", dot: "bg-amber-500/60", text: "text-muted-foreground" },
  idle: { label: "Idle", dot: "bg-muted-foreground/45", text: "text-muted-foreground/70" },
  done: { label: "Done", dot: "bg-emerald-500", text: "text-muted-foreground/70" },
  failed: { label: "Failed", dot: "bg-rose-500", text: "text-rose-500" },
};

const WORKING_DOTS = [0, 1, 2, 1, 2, 3, 2, 3, 4];

export function subagentStatusLabel(status: SubagentStatus) {
  return STATUS[status].label;
}

export function SubagentStatusMark({ status, className }: { status: SubagentStatus; className?: string }) {
  return (
    <span role="img" aria-label={STATUS[status].label} title={STATUS[status].label} className={cn("inline-flex size-3 shrink-0 items-center justify-center", className)}>
      {status === "working" ? (
        <span className="autopr-subagent-working grid grid-cols-3 gap-[2px]">
          {WORKING_DOTS.map((step, index) => (
            <span key={index} className="size-[2px] rounded-full bg-amber-500" style={{ animationDelay: `${step * 140}ms` }} />
          ))}
        </span>
      ) : (
        <span className={cn("size-2 rounded-full", STATUS[status].dot)} />
      )}
    </span>
  );
}

export function useThreadSubagents(threadId: string, enabled = true) {
  return useQuery(api.subagents.tree, enabled ? { threadId } : "skip");
}

function parentPath(path: string) {
  return path.split(".").slice(0, -1).join(".");
}

export function findSubagent(subagents: ReadonlyArray<ThreadSubagent> | undefined, ref: string) {
  const path = ref.replace(/^subagent\s+/i, "").trim();
  const prefix = subagents?.[0] ? parentPath(subagents[0].path) : undefined;
  return subagents?.find((subagent) => subagent.path === path || (prefix && subagent.path === `${prefix}.${path}`));
}

export function subagentRefOf(slug: string, input: unknown, output: unknown) {
  if (!isSubagentTool(slug) || slug === "subagent_list" || slug === "subagent_models") return undefined;
  const ref = typeof input === "object" && input !== null && "subagent" in input ? input.subagent : undefined;
  if (typeof ref === "string" && ref.trim()) return ref;
  const drafted = typeof output === "string" ? /Subagent (\d+(?:\.\d+)*)/.exec(output) : null;
  return drafted?.[1];
}

export function subagentLink(subagent: Pick<ThreadSubagent, "threadId" | "path" | "title">): ThreadSubagentLink {
  return { threadId: subagent.threadId, path: subagent.path, title: subagent.title };
}

export interface SubagentNode {
  subagent: ThreadSubagent;
  children: SubagentNode[];
}

const lastIndex = (path: string) => Number(path.split(".").at(-1));

export function subagentTree(subagents: ReadonlyArray<ThreadSubagent>): SubagentNode[] {
  const nodes = new Map(subagents.map((subagent) => [subagent.path, { subagent, children: [] as SubagentNode[] }]));
  const roots: SubagentNode[] = [];
  for (const node of nodes.values()) (nodes.get(parentPath(node.subagent.path))?.children ?? roots).push(node);
  const newestFirst = (list: SubagentNode[]): SubagentNode[] => {
    list.sort((left, right) => lastIndex(right.subagent.path) - lastIndex(left.subagent.path));
    for (const node of list) newestFirst(node.children);
    return list;
  };
  return newestFirst(roots);
}

function ProviderLogo({ provider }: { provider: string | undefined }) {
  if (!isAgentProvider(provider)) return null;
  const Logo = provider === "anthropic" ? AnthropicLogo : OpenAILogo;
  return <Logo className="size-3 shrink-0 opacity-75" />;
}

function SubagentRow({ subagent, onOpen }: { subagent: ThreadSubagent; onOpen?: OpenSubagent | undefined }) {
  const age = formatRelativeTime(subagent.updatedAt);
  const content = (
    <>
      <SubagentStatusMark status={subagent.status} className="mt-[3px]" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 text-muted-foreground/70">{subagentLabel(subagent.path)}</span>
          <span className="min-w-0 truncate text-foreground/90">{subagent.title}</span>
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground/65">
          <ProviderLogo provider={subagent.provider} />
          {subagent.model ? <span className="min-w-0 truncate">{subagent.model}</span> : null}
          {subagent.model && age ? <span aria-hidden="true">·</span> : null}
          {age ? <span className="shrink-0 tabular-nums">{age}</span> : null}
          {subagent.pullRequest ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums">
                <GitPullRequest className="size-3" aria-hidden="true" />
                #{subagent.pullRequest.number}
              </span>
            </>
          ) : null}
        </span>
      </span>
    </>
  );
  const className = "flex w-full min-w-0 items-start gap-2 rounded-[var(--radius-md)] px-1.5 py-1.5 text-left";
  return onOpen ? (
    <button
      type="button"
      title={`Open ${subagentLabel(subagent.path)}`}
      className={cn(className, "transition-colors hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45")}
      onClick={() => onOpen(subagentLink(subagent))}
    >
      {content}
    </button>
  ) : (
    <div className={className}>{content}</div>
  );
}

function SubagentBranch({ nodes, onOpen, nested }: { nodes: ReadonlyArray<SubagentNode>; onOpen?: OpenSubagent | undefined; nested?: boolean }) {
  return (
    <ul className={cn("list-none", nested && "pl-3")}>
      {nodes.map((node) => (
        <li key={node.subagent.threadId}>
          <div className="flex min-w-0 items-start">
            {nested ? <CornerDownRight className="mt-2 size-3 shrink-0 text-muted-foreground/40" aria-hidden="true" /> : null}
            <SubagentRow subagent={node.subagent} onOpen={onOpen} />
          </div>
          {node.children.length > 0 ? <SubagentBranch nodes={node.children} onOpen={onOpen} nested /> : null}
        </li>
      ))}
    </ul>
  );
}

export function ThreadSubagentList({ subagents, onOpen }: { subagents: ReadonlyArray<ThreadSubagent>; onOpen?: OpenSubagent | undefined }) {
  const nodes = useMemo(() => subagentTree(subagents), [subagents]);
  return (
    <div className="text-[12.5px]">
      <SubagentBranch nodes={nodes} onOpen={onOpen} />
    </div>
  );
}

export function ThreadSubagentsPanel({ subagents, onOpen }: { subagents: ReadonlyArray<ThreadSubagent>; onOpen?: OpenSubagent | undefined }) {
  const [expandedOverride, setExpandedOverride] = useState<boolean>();
  const working = subagents.filter((subagent) => subagent.status === "working");
  const expanded = expandedOverride ?? working.length > 0;

  return (
    <div className="autopr-sub-agent-activity relative z-0 -mb-px mx-3 overflow-hidden rounded-t-[16px] border border-b-0">
      <button
        type="button"
        aria-expanded={expanded}
        className="flex h-9 w-full min-w-0 items-center gap-1.5 px-3 text-left text-[12px] transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45"
        onClick={() => setExpandedOverride(!expanded)}
      >
        <span className="shrink-0 font-medium text-foreground/90">Subagents</span>
        <span className="shrink-0 tabular-nums text-muted-foreground/70">{subagents.length}</span>
        <ChevronDown
          className={cn("size-3.5 shrink-0 text-muted-foreground/70 transition-transform motion-reduce:transition-none", !expanded && "-rotate-90")}
          aria-hidden="true"
        />
        {!expanded && working.length > 0 ? (
          <span className="ml-auto flex min-w-0 items-center gap-1.5 text-muted-foreground/75">
            <SubagentStatusMark status="working" />
            <span className="min-w-0 truncate">{working.length === 1 ? working[0]?.title : `${working.length} working`}</span>
          </span>
        ) : null}
      </button>
      {expanded ? (
        <div className="max-h-56 overflow-y-auto border-t border-border/45 px-1.5 py-1">
          <ThreadSubagentList subagents={subagents} onOpen={onOpen} />
        </div>
      ) : null}
    </div>
  );
}

export function SubagentReportCard({
  reports,
  onOpen,
  children,
}: {
  reports: ReadonlyArray<SubagentReportEntry>;
  onOpen?: OpenSubagent | undefined;
  children: ReactNode;
}) {
  return (
    <div className="w-full min-w-0 overflow-hidden rounded-[var(--radius-lg)] border border-border/60 bg-muted/25 text-left">
      <p className="px-3.5 pt-2.5 text-[11px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
        Subagent report
      </p>
      <ul className="px-1.5 pb-1.5 pt-1">
        {reports.map((report) => (
          <li key={`${report.threadId}-${report.reportedAt ?? ""}`} className="flex min-h-9 items-center gap-2.5 rounded-md px-2">
            <SubagentStatusMark status={report.status} />
            <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">{report.path}</span>
            {onOpen ? (
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left text-[13.5px] font-medium text-foreground hover:underline focus-visible:underline focus-visible:outline-none"
                onClick={() => onOpen({ threadId: report.threadId, path: report.path, title: report.title })}
              >
                {report.title}
              </button>
            ) : (
              <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-foreground">{report.title}</span>
            )}
            {report.pullRequest?.url ? (
              <a
                href={report.pullRequest.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex shrink-0 items-center gap-1 text-[12px] tabular-nums text-muted-foreground hover:text-foreground"
              >
                <GitPullRequest className="size-3.5" aria-hidden="true" />
                #{report.pullRequest.number}
              </a>
            ) : null}
            <span className={cn("shrink-0 text-[12px]", STATUS[report.status].text)}>{STATUS[report.status].label}</span>
          </li>
        ))}
      </ul>
      <details className="group border-t border-border/50">
        <summary className="flex cursor-pointer list-none items-center gap-1 px-3.5 py-2 text-[12px] text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight className="size-3 transition-transform group-open:rotate-90" aria-hidden="true" />
          What they said
        </summary>
        <div className="px-3.5 pb-3 text-[14px] leading-[1.65] [overflow-wrap:anywhere]">{children}</div>
      </details>
    </div>
  );
}
