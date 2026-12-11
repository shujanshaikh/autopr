import { DEFAULT_PILOT_FACE, PILOT_DIGEST_FILE } from "@autopr/shared/pilot";
import { activeRun, isThreadBusy } from "@autopr/shared/thread-run";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { v } from "convex/values";
import { Clock, Effect } from "effect";

import { internalMutation, mutation, query } from "./_generated/server";
import { findOwnedThread, identityOrganizationId, requireOwnedProject, requireOwnedThread } from "./lib/auth";
import { deleteDriveData, driveFile, pilotDrive } from "./lib/drive";
import { ClientError } from "./lib/errors";
import { currentUserId, dbRead, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { insertNewThread } from "./lib/newThread";
import {
  pilotPaused,
  crewMemberActive,
  crewOf,
  crewSummary,
  findPilot,
  MAX_CREW_THREADS,
  releaseCrew,
  requirePilot,
  requirePilotFace,
  requirePilotName,
} from "./lib/pilot";
import { requestedAgentProviderValidator, requestedReasoningEffortValidator, storedAgentProvider, storedReasoningEffort } from "./lib/projectSettings";

const modelArgs = {
  agentProvider: v.optional(requestedAgentProviderValidator),
  agentModel: v.optional(v.string()),
  agentReasoningEffort: v.optional(requestedReasoningEffortValidator),
};

const crewFull = () => new ClientError({
  code: "CREW_FULL",
  message: `A crew can have ${MAX_CREW_THREADS} active threads. Release or archive finished threads first.`,
});

export const create = mutation({
  args: { projectId: v.string(), name: v.string(), face: v.optional(v.string()), deviceId: v.optional(v.string()), ...modelArgs },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const { projectId, name, face, ...model } = args;
    const project = yield* requireOwnedProject(projectId, authorId);
    return yield* insertNewThread(authorId, project, {
      ...model,
      title: yield* requirePilotName(name),
      pilot: {
        face: yield* requirePilotFace(face ?? DEFAULT_PILOT_FACE),
        organizationId: yield* identityOrganizationId,
        automaticTurns: 0,
      },
    });
  })),
});

export const promote = mutation({
  args: { threadId: v.string(), name: v.string(), face: v.optional(v.string()) },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    if (thread.pilot || thread.pilotThreadId || thread.parentThreadId || thread.subagent) {
      return yield* new ClientError({ code: "THREAD_CANNOT_BE_PILOT", message: "Only a thread outside a crew can become a Pilot." });
    }
    const now = yield* Clock.currentTimeMillis;
    const title = yield* requirePilotName(args.name);
    const pilot = {
      face: yield* requirePilotFace(args.face ?? DEFAULT_PILOT_FACE),
      organizationId: yield* identityOrganizationId,
      automaticTurns: 0,
    };
    yield* dbWrite((db) => db.patch(thread._id, {
      title,
      pilot,
      pinnedAt: undefined,
      snoozedUntil: undefined,
      settledOverride: undefined,
      settledAt: undefined,
      updatedAt: now,
    }));
    return null;
  })),
});

export const demote = mutation({
  args: { threadId: v.string() },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const pilot = yield* requirePilot(args.threadId, yield* currentUserId);
    yield* releaseCrew(pilot);
    yield* deleteDriveData(pilot.authorId, pilotDrive(pilot.threadId));
    const updatedAt = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(pilot._id, { pilot: undefined, updatedAt }));
    return null;
  })),
});

export const setArchived = mutation({
  args: { threadId: v.string(), archived: v.boolean() },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const pilot = yield* requirePilot(args.threadId, yield* currentUserId);
    if (args.archived && activeRun(pilot)) {
      return yield* new ClientError({ code: "THREAD_IS_RUNNING", message: "A working Pilot cannot be archived." });
    }
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(pilot._id, {
      pilot: { ...pilot.pilot, archivedAt: args.archived ? now : undefined, automaticTurns: 0 },
      updatedAt: now,
    }));
    return null;
  })),
});

export const addToCrew = mutation({
  args: { pilotThreadId: v.string(), threadId: v.string() },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const pilot = yield* requirePilot(args.pilotThreadId, authorId);
    const thread = yield* findOwnedThread(args.threadId, authorId);
    if (!thread || thread.pilot || thread.parentThreadId || thread.subagent || thread.projectId !== pilot.projectId) {
      return yield* new ClientError({
        code: "THREAD_CANNOT_JOIN_CREW",
        message: "A crew thread must be a regular thread in the Pilot's project.",
      });
    }
    if (thread.pilotThreadId === pilot.threadId) return null;
    const now = yield* Clock.currentTimeMillis;
    if (isThreadBusy(thread, now)) {
      return yield* new ClientError({
        code: "THREAD_IS_RUNNING",
        message: "Wait for the thread to finish its turn before adding it to a crew.",
      });
    }
    const active = (yield* crewOf(pilot)).filter((member) => crewMemberActive(member, now));
    if (!isThreadSettled(thread, now) && active.length >= MAX_CREW_THREADS) {
      return yield* crewFull();
    }
    yield* dbWrite((db) => db.patch(thread._id, {
      pilotThreadId: pilot.threadId,
      crewReportAt: undefined,
      pinnedAt: undefined,
      snoozedUntil: undefined,
    }));
    return null;
  })),
});

export const removeFromCrew = mutation({
  args: { threadId: v.string() },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    if (thread.pilotThreadId) yield* dbWrite((db) => db.patch(thread._id, { pilotThreadId: undefined, crewReportAt: undefined }));
    return null;
  })),
});

export const startCrewThread = mutation({
  args: {
    pilotThreadId: v.string(),
    title: v.string(),
    agentProvider: v.optional(requestedAgentProviderValidator),
    agentModel: v.optional(v.string()),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const pilot = yield* requirePilot(args.pilotThreadId, authorId);
    const now = yield* Clock.currentTimeMillis;
    const active = (yield* crewOf(pilot)).filter((member) => crewMemberActive(member, now));
    if (active.length >= MAX_CREW_THREADS) {
      return yield* crewFull();
    }
    const ownModel = args.agentProvider === undefined && args.agentModel === undefined;
    const pilotHarness = storedAgentProvider(pilot.agentProvider);
    return yield* insertNewThread(authorId, yield* requireOwnedProject(pilot.projectId, authorId), {
      title: args.title,
      agentProvider: ownModel ? pilotHarness : args.agentProvider,
      agentModel: ownModel ? pilotHarness && pilot.agentModel : args.agentModel,
      agentReasoningEffort: ownModel && pilotHarness ? storedReasoningEffort(pilot.agentReasoningEffort) : undefined,
      pilotThreadId: pilot.threadId,
      deviceId: pilot.deviceId,
    });
  })),
});

export const roster = query({
  args: { pilotThreadId: v.string(), includeProject: v.optional(v.boolean()) },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const pilot = yield* requirePilot(args.pilotThreadId, authorId);
    const now = yield* Clock.currentTimeMillis;
    const crew = (yield* crewOf(pilot)).map((thread) => crewSummary(thread, now));
    if (!args.includeProject) return { crew, others: [] };
    const project = yield* dbRead((db) => db
      .query("threads")
      .withIndex("by_author_project", (q) => q.eq("authorId", authorId).eq("projectId", pilot.projectId))
      .collect());
    return {
      crew,
      others: project
        .filter((thread) => !thread.pilot && !thread.parentThreadId && !thread.subagent && !thread.pilotThreadId)
        .filter((thread) => !isThreadSettled(thread, now))
        .map((thread) => crewSummary(thread, now)),
    };
  })),
});

export const crewMember = query({
  args: { pilotThreadId: v.string(), threadId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const pilot = yield* requirePilot(args.pilotThreadId, authorId);
    const thread = yield* findOwnedThread(args.threadId, authorId);
    if (!thread || thread.pilotThreadId !== pilot.threadId) {
      return yield* new ClientError({ code: "NOT_IN_CREW", message: "That thread is not in this Pilot's crew." });
    }
    return { projectId: thread.projectId, ...crewSummary(thread, yield* Clock.currentTimeMillis) };
  })),
});

export const pendingReports = query({
  args: { pilotThreadId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const pilot = yield* findPilot(args.pilotThreadId, authorId);
    if (!pilot) return { status: "missing" as const };
    if (pilot.pilot.archivedAt) return { status: "archived" as const };
    if (pilotPaused(pilot.pilot)) return { status: "paused" as const };
    const now = yield* Clock.currentTimeMillis;
    const reports = (yield* crewOf(pilot)).flatMap((thread) => thread.crewReportAt
      ? [{ ...crewSummary(thread, now), reportedAt: thread.crewReportAt }]
      : []);
    return {
      status: "ready" as const,
      pilot: { projectId: pilot.projectId, name: pilot.title },
      reports: reports.sort((left, right) => left.reportedAt - right.reportedAt),
    };
  })),
});

export const restoreReports = mutation({
  args: {
    pilotThreadId: v.string(),
    messageId: v.string(),
    reports: v.array(v.object({ threadId: v.string(), reportedAt: v.number() })),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const pilot = yield* requirePilot(args.pilotThreadId, authorId);
    const message = yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.messageId))
      .unique());
    if (message?.threadId !== pilot.threadId) return null;
    for (const report of args.reports) {
      const thread = yield* findOwnedThread(report.threadId, authorId);
      if (thread?.pilotThreadId === pilot.threadId && thread.crewReportAt === undefined) {
        yield* dbWrite((db) => db.patch(thread._id, { crewReportAt: report.reportedAt }));
      }
    }
    yield* dbWrite((db) => db.patch(pilot._id, {
      pilot: { ...pilot.pilot, automaticTurns: Math.max(0, pilot.pilot.automaticTurns - 1) },
    }));
    return null;
  })),
});

export const setNeedsYouInternal = internalMutation({
  args: { authorId: v.string(), pilotThreadId: v.string(), needsYou: v.number(), digestKey: v.union(v.string(), v.null()) },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const pilot = yield* findPilot(args.pilotThreadId, args.authorId);
    const digest = yield* driveFile(args.authorId, pilotDrive(args.pilotThreadId), PILOT_DIGEST_FILE);
    if ((digest?.r2Key ?? null) !== args.digestKey) return null;
    if (pilot && (pilot.pilot.needsYou ?? 0) !== args.needsYou) {
      yield* dbWrite((db) => db.patch(pilot._id, { pilot: { ...pilot.pilot, needsYou: args.needsYou } }));
    }
    return null;
  })),
});
