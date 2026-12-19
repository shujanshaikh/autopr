import { type SubagentStatus } from "@autopr/shared/subagent";
import { isThreadBusy } from "@autopr/shared/thread-run";
import { type Infer, v } from "convex/values";
import { Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { findOwnedThread } from "./auth";
import { dbRead } from "./functions";

export const subagentPlacementValidator = v.union(v.literal("shared"), v.literal("fresh"));

export const subagentStateValidator = v.object({
  parentThreadId: v.string(),
  path: v.string(),
  prompt: v.string(),
  placement: v.optional(subagentPlacementValidator),
  machineThreadId: v.optional(v.string()),
  startedAt: v.optional(v.number()),
  rest: v.optional(v.union(v.literal("done"), v.literal("idle"))),
  deferredReportAt: v.optional(v.number()),
  reportAt: v.optional(v.number()),
  reportReleasedByRunId: v.optional(v.string()),
});

export type SubagentState = Infer<typeof subagentStateValidator>;

type MachineOwner = Pick<Doc<"threads">, "parentThreadId" | "subagent">;

export function machineOwnerId(thread: MachineOwner) {
  return thread.parentThreadId ?? (thread.subagent?.placement === "shared" ? thread.subagent.machineThreadId : undefined);
}

export function hasOwnMachine(thread: MachineOwner) {
  return !machineOwnerId(thread) && (!thread.subagent || thread.subagent.placement === "fresh");
}

export const subagentsOf = Effect.fnUntraced(function* (parent: Pick<Doc<"threads">, "threadId" | "authorId">) {
  const children = yield* dbRead((db) => db
    .query("threads")
    .withIndex("by_subagent_parent", (q) => q.eq("subagent.parentThreadId", parent.threadId))
    .collect());
  return children
    .filter((child) => child.authorId === parent.authorId)
    .sort((left, right) => left.createdAt - right.createdAt);
});

export const subagentDescendants = Effect.fnUntraced(function* (thread: Pick<Doc<"threads">, "threadId" | "authorId">) {
  const found: Doc<"threads">[] = [];
  let level = yield* subagentsOf(thread);
  while (level.length > 0) {
    found.push(...level);
    level = (yield* Effect.forEach(level, subagentsOf, { concurrency: "unbounded" })).flat();
  }
  return found;
});

export function subagentStatus(thread: Doc<"threads">, children: ReadonlyArray<Doc<"threads">>, now: number): SubagentStatus {
  if (!thread.subagent?.startedAt) return "draft";
  if (isThreadBusy(thread, now)) return "working";
  if (children.some((child) => isThreadBusy(child, now))) return "waiting";
  if (thread.lastRun?.issue) return "failed";
  return thread.subagent.rest ?? "idle";
}

export function subagentSummary(thread: Doc<"threads">, children: ReadonlyArray<Doc<"threads">>, now: number) {
  const state = thread.subagent;
  const pullRequest = thread.pullRequest;
  return {
    threadId: thread.threadId,
    path: state?.path ?? "",
    title: thread.title,
    status: subagentStatus(thread, children, now),
    placement: state?.placement,
    prompt: state?.startedAt ? "" : state?.prompt ?? "",
    provider: thread.agentProvider,
    model: thread.agentModel,
    sandboxId: state?.placement === "fresh" ? thread.sandboxId : undefined,
    baseBranch: state?.placement === "fresh" ? thread.baseBranch : undefined,
    branch: state?.placement === "fresh" ? thread.featureBranch : undefined,
    pushed: Boolean(thread.upstreamBranch || thread.pullRequest),
    issue: thread.lastRun?.issue?.message,
    subagents: children.length,
    pullRequest: pullRequest && {
      number: pullRequest.number,
      url: pullRequest.url,
      state: pullRequest.imported?.state ?? thread.gitStatus?.pullRequest?.state,
    },
    updatedAt: thread.updatedAt,
    reportAt: state?.reportAt,
  };
}

export type SubagentSummary = ReturnType<typeof subagentSummary>;

export const pendingSubagentReports = Effect.fnUntraced(function* (parent: Pick<Doc<"threads">, "threadId" | "authorId">) {
  return (yield* subagentsOf(parent)).filter((child) => child.subagent?.reportAt !== undefined);
});

export const findSubagentAncestor = Effect.fnUntraced(function* (
  state: SubagentState,
  authorId: string,
  matches: (ancestor: SubagentState) => boolean,
) {
  let parentId = state.parentThreadId;
  while (true) {
    const parent = yield* findOwnedThread(parentId, authorId);
    if (!parent?.subagent) return;
    const { subagent } = parent;
    if (matches(subagent)) return { parent, subagent };
    parentId = subagent.parentThreadId;
  }
});

export const subagentWakeTargets = Effect.fnUntraced(function* (
  thread: Doc<"threads">,
  { runId = thread.lastRun?.runId, stopped }: { runId?: string; stopped?: boolean },
) {
  const state = thread.subagent;
  if (state?.rest === "idle" || runId !== thread.lastRun?.runId) {
    if (!state || !runId) return [];
    const releasedByRun = (report: SubagentState) => report.reportAt !== undefined && report.reportReleasedByRunId === runId;
    if (releasedByRun(state)) return [state.parentThreadId];
    const released = yield* findSubagentAncestor(state, thread.authorId, releasedByRun);
    return released ? [released.subagent.parentThreadId] : [];
  }
  const parentId = state?.reportAt !== undefined ? state.parentThreadId : undefined;
  const ownReports = stopped ? [] : yield* pendingSubagentReports(thread);
  return [...(parentId ? [parentId] : []), ...(ownReports.length > 0 ? [thread.threadId] : [])];
});
