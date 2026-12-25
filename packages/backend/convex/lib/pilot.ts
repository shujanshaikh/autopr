import { isPilotFace, MAX_PILOT_AUTOMATIC_TURNS, MAX_PILOT_NAME_LENGTH } from "@autopr/shared/pilot";
import { activeRun, isThreadBusy } from "@autopr/shared/thread-run";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { type Infer, v } from "convex/values";
import { Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { findOwnedThread } from "./auth";
import { autopilotStatus } from "./autopilot";
import { ClientError } from "./errors";
import { dbRead, dbWrite } from "./functions";

export const MAX_CREW_THREADS = 12;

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

export const requirePilotName = Effect.fnUntraced(function* (input: string) {
  const name = input.trim();
  if (!name || name.length > MAX_PILOT_NAME_LENGTH) {
    return yield* new ClientError({ code: "INVALID_PILOT_NAME", message: `Name the Pilot in 1 to ${MAX_PILOT_NAME_LENGTH} characters.` });
  }
  return name;
});

export const requirePilotFace = Effect.fnUntraced(function* (face: string) {
  if (!isPilotFace(face)) return yield* new ClientError({ code: "INVALID_PILOT_FACE" });
  return face;
});

export function pilotPaused(pilot: PilotState) {
  return pilot.automaticTurns >= MAX_PILOT_AUTOMATIC_TURNS;
}

export const findPilot = Effect.fnUntraced(function* (pilotThreadId: string, authorId: string) {
  const thread = yield* findOwnedThread(pilotThreadId, authorId);
  return thread?.pilot ? { ...thread, pilot: thread.pilot } : null;
});

export const requirePilot = Effect.fnUntraced(function* (pilotThreadId: string, authorId: string) {
  const pilot = yield* findPilot(pilotThreadId, authorId);
  if (!pilot) return yield* new ClientError({ code: "PILOT_NOT_FOUND", message: "That Pilot no longer exists." });
  return pilot;
});

export const crewOf = Effect.fnUntraced(function* (pilot: Pick<Doc<"threads">, "threadId" | "authorId">) {
  const threads = yield* dbRead((db) => db.query("threads").withIndex("by_pilot", (q) => q.eq("pilotThreadId", pilot.threadId)).collect());
  return threads.filter((thread) => thread.authorId === pilot.authorId);
});

export const crewReportsWaiting = Effect.fnUntraced(function* (pilot: Pick<Doc<"threads">, "threadId" | "authorId">) {
  return (yield* crewOf(pilot)).some((member) => member.crewReportAt !== undefined);
});

export const pilotDriveOwner = Effect.fnUntraced(function* (thread: Doc<"threads">) {
  if (thread.pilot) return { pilotThreadId: thread.threadId, role: "pilot" as const };
  if (!thread.pilotThreadId) return null;
  const pilot = yield* findPilot(thread.pilotThreadId, thread.authorId);
  return pilot ? { pilotThreadId: pilot.threadId, role: "crew" as const } : null;
});

export const releaseCrew = Effect.fnUntraced(function* (pilot: Doc<"threads">) {
  for (const member of yield* crewOf(pilot)) {
    yield* dbWrite((db) => db.patch(member._id, { pilotThreadId: undefined, crewReportAt: undefined }));
  }
});

export function crewMemberActive(thread: Doc<"threads">, now: number) {
  return isThreadBusy(thread, now) || !isThreadSettled(thread, now);
}

export type CrewStatus = "working" | "failed" | "idle" | "archived";

export function crewStatus(thread: Doc<"threads">, now: number): CrewStatus {
  if (activeRun(thread)) return "working";
  if (isThreadSettled(thread, now)) return "archived";
  return thread.lastRun?.issue ? "failed" : "idle";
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
    issue: thread.lastRun?.issue?.message,
    uncommittedChanges: thread.gitStatus?.hasWorkingTreeChanges,
    pullRequest: thread.pullRequest && {
      number: thread.pullRequest.number,
      url: thread.pullRequest.url,
      state: thread.pullRequest.imported?.state ?? thread.gitStatus?.pullRequest?.state,
      draft: thread.pullRequest.imported?.draft ?? thread.gitStatus?.pullRequest?.draft,
      autopilot: observed,
      checks: checks && !observed ? { passed: checks.passed, failed: checks.failed, pending: checks.pending } : undefined,
    },
  };
}

export type CrewSummary = ReturnType<typeof crewSummary>;
