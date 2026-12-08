import { v } from "convex/values";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import type { RunIssue } from "./lib/agentRun";
import { RETIRED_FIELDS, type RetiredTable } from "./lib/retiredFields";

const TABLES = ["threads", "projects", "sandboxCosts", "userSettings"] as const satisfies readonly RetiredTable[];

const PAGE_SIZE = 25;
const PAGE_BYTES = 6 * 1_024 * 1_024;

type Thread = Doc<"threads">;
type ImportedPullRequest = NonNullable<NonNullable<Thread["pullRequest"]>["imported"]>;

interface FlatThread {
  activeTurn?: { runId: string; assistantMessageId: string; stopped?: boolean };
  agentRunIssue?: RunIssue;
  currentRunId?: string;
  githubPullRequestBaseRepository?: string;
  githubPullRequestDraft?: boolean;
  githubPullRequestHeadBranch?: string;
  githubPullRequestHeadCanPush?: boolean;
  githubPullRequestHeadCloneUrl?: string;
  githubPullRequestHeadRepository?: string;
  githubPullRequestHeadSha?: string;
  githubPullRequestIsFork?: boolean;
  githubPullRequestState?: ImportedPullRequest["state"];
  githubPullRequestTitle?: string;
  lastFinishedRunId?: string;
  pullRequestBranch?: string;
  pullRequestNumber?: number;
  pullRequestUrl?: string;
  runReservation?: { assistantMessageId: string; expiresAt: number };
}

function lastRunOf(thread: Thread & FlatThread): Thread["lastRun"] {
  const issue = thread.agentRunIssue;
  const runId = thread.lastFinishedRunId ?? issue?.runId;
  return runId ? { runId, issue } : undefined;
}

function runOf(thread: Thread & FlatThread): Thread["run"] {
  const { currentRunId, activeTurn, runReservation } = thread;
  if (thread.lastRun) return undefined;
  if (currentRunId && activeTurn) {
    return { status: "running", runId: currentRunId, assistantMessageId: activeTurn.assistantMessageId, stopped: activeTurn.stopped };
  }
  return runReservation && runReservation.expiresAt > Date.now() ? { status: "queued", ...runReservation } : undefined;
}

function importedOf(thread: FlatThread): ImportedPullRequest | undefined {
  const {
    githubPullRequestTitle: title,
    githubPullRequestState: state,
    githubPullRequestHeadRepository: headRepository,
    githubPullRequestHeadCloneUrl: headCloneUrl,
    githubPullRequestHeadBranch: headBranch,
    githubPullRequestHeadSha: headSha,
    githubPullRequestBaseRepository: baseRepository,
  } = thread;
  if (!title || !state || !headRepository || !headCloneUrl || !headBranch || !headSha || !baseRepository) return undefined;
  return {
    title,
    state,
    draft: thread.githubPullRequestDraft ?? false,
    headRepository,
    headCloneUrl,
    headBranch,
    headSha,
    headCanPush: thread.githubPullRequestHeadCanPush ?? false,
    baseRepository,
    isFork: thread.githubPullRequestIsFork ?? false,
  };
}

function pullRequestOf(thread: Thread & FlatThread): Thread["pullRequest"] {
  const { pullRequestNumber: number, pullRequestUrl: url } = thread;
  if (!number || !url) return undefined;
  return { number, url, branch: thread.pullRequestBranch ?? thread.featureBranch ?? "", imported: importedOf(thread) };
}

function groupedThread(thread: Thread & FlatThread): Partial<Thread> {
  return {
    run: thread.run ?? runOf(thread),
    lastRun: thread.lastRun ?? lastRunOf(thread),
    pullRequest: thread.pullRequest ?? pullRequestOf(thread),
  };
}

async function sweep(ctx: MutationCtx, table: RetiredTable, cursor: string | null) {
  const { page, isDone, continueCursor } = await ctx.db.query(table).paginate({ cursor, numItems: PAGE_SIZE, maximumBytesRead: PAGE_BYTES });
  for (const row of page) {
    const retired = RETIRED_FIELDS[table].filter((field) => field in row);
    if (retired.length === 0) continue;
    await ctx.db.patch(row._id, {
      ...(table === "threads" ? groupedThread(row as Thread) : {}),
      ...Object.fromEntries(retired.map((field) => [field, undefined])),
    });
  }
  return isDone ? undefined : continueCursor;
}

export const retireFlatFields = internalMutation({
  args: { table: v.optional(v.union(...TABLES.map((table) => v.literal(table)))), cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const table = args.table ?? TABLES[0];
    const cursor = await sweep(ctx, table, args.cursor ?? null);
    const next = cursor ? { table, cursor } : { table: TABLES[TABLES.indexOf(table) + 1] };
    if (next.table) await ctx.scheduler.runAfter(0, internal.migrations.retireFlatFields, next);
    return null;
  },
});
