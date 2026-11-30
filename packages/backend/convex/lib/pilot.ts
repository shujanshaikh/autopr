import { isPilotFace, MAX_PILOT_NAME_LENGTH } from "@autopr/shared/pilot";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { ConvexError, type Infer, v } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { findOwnedThread } from "./auth";
import { autopilotStatus } from "./autopilot";

export const MAX_CREW_THREADS = 12;
export const MAX_PILOT_AUTOMATIC_TURNS = 30;

export const pilotStateValidator = v.object({
  face: v.string(),
  organizationId: v.optional(v.string()),
  archivedAt: v.optional(v.number()),
  automaticTurns: v.number(),
  needsYou: v.optional(v.number()),
});

export type PilotState = Infer<typeof pilotStateValidator>;

export const MAX_PILOT_WAKE_RETRIES = 2;

export interface PilotWake {
  pilotThreadId: string;
  authorId: string;
  organizationId?: string;
  retry?: number;
}

type DbCtx = Pick<QueryCtx, "db">;

export function requirePilotName(input: string) {
  const name = input.trim();
  if (!name || name.length > MAX_PILOT_NAME_LENGTH) {
    throw new ConvexError({ code: "INVALID_PILOT_NAME", message: `Name the Pilot in 1 to ${MAX_PILOT_NAME_LENGTH} characters.` });
  }
  return name;
}

export function requirePilotFace(face: string) {
  if (!isPilotFace(face)) throw new ConvexError({ code: "INVALID_PILOT_FACE" });
  return face;
}

export function pilotPaused(pilot: PilotState) {
  return pilot.automaticTurns >= MAX_PILOT_AUTOMATIC_TURNS;
}

export async function findPilot(ctx: DbCtx, pilotThreadId: string, authorId: string) {
  const thread = await findOwnedThread(ctx, pilotThreadId, authorId);
  return thread?.pilot ? { ...thread, pilot: thread.pilot } : null;
}

export async function requirePilot(ctx: DbCtx, pilotThreadId: string, authorId: string) {
  const pilot = await findPilot(ctx, pilotThreadId, authorId);
  if (!pilot) throw new ConvexError({ code: "PILOT_NOT_FOUND", message: "That Pilot no longer exists." });
  return pilot;
}

export async function crewOf(ctx: DbCtx, pilot: Pick<Doc<"threads">, "threadId" | "authorId">) {
  const threads = await ctx.db
    .query("threads")
    .withIndex("by_pilot", (q) => q.eq("pilotThreadId", pilot.threadId))
    .collect();
  return threads.filter((thread) => thread.authorId === pilot.authorId);
}

export async function pilotDriveOwner(ctx: DbCtx, thread: Doc<"threads">) {
  if (thread.pilot) return { pilotThreadId: thread.threadId, role: "pilot" as const };
  if (!thread.pilotThreadId) return null;
  const pilot = await findPilot(ctx, thread.pilotThreadId, thread.authorId);
  return pilot ? { pilotThreadId: pilot.threadId, role: "crew" as const } : null;
}

export async function releaseCrew(ctx: MutationCtx, pilot: Doc<"threads">) {
  for (const member of await crewOf(ctx, pilot)) {
    await ctx.db.patch(member._id, { pilotThreadId: undefined, crewReportAt: undefined });
  }
}

export function crewMemberActive(thread: Doc<"threads">, now: number) {
  const reserved = thread.runReservation !== undefined && thread.runReservation.expiresAt > now;
  return Boolean(thread.currentRunId) || reserved || !isThreadSettled(thread, now);
}

export type CrewStatus = "working" | "failed" | "idle" | "archived";

export function crewStatus(thread: Doc<"threads">, now: number): CrewStatus {
  if (thread.isLive || thread.currentRunId) return "working";
  if (isThreadSettled(thread, now)) return "archived";
  return thread.agentRunIssue || thread.workflowIssue ? "failed" : "idle";
}

export function crewSummary(thread: Doc<"threads">, now: number) {
  const checks = thread.gitStatus?.pullRequest?.checks;
  const observed = thread.autopilot?.enabled ? autopilotStatus(thread.autopilot)?.label : undefined;
  return {
    threadId: thread.threadId,
    title: thread.title,
    status: crewStatus(thread, now),
    updatedAt: thread.updatedAt,
    branch: thread.featureBranch,
    model: thread.agentModel,
    issue: thread.agentRunIssue?.message ?? thread.workflowIssue?.message,
    uncommittedChanges: thread.gitStatus?.hasWorkingTreeChanges,
    pullRequest: thread.pullRequestNumber === undefined ? undefined : {
      number: thread.pullRequestNumber,
      url: thread.pullRequestUrl,
      state: thread.githubPullRequestState ?? thread.gitStatus?.pullRequest?.state,
      draft: thread.githubPullRequestDraft ?? thread.gitStatus?.pullRequest?.draft,
      autopilot: observed,
      checks: checks && !observed ? { passed: checks.passed, failed: checks.failed, pending: checks.pending } : undefined,
    },
  };
}

export type CrewSummary = ReturnType<typeof crewSummary>;
