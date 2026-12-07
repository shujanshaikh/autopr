import { DEFAULT_PILOT_FACE, PILOT_DIGEST_FILE } from "@autopr/shared/pilot";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { ConvexError, v } from "convex/values";

import { internalMutation, mutation, query } from "./_generated/server";
import { findOwnedThread, identityOrganizationId, requireOwnedProject, requireOwnedThread, requireUserId } from "./lib/auth";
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
import { deleteDriveData, driveFile, pilotDrive } from "./lib/drive";
import { insertNewThread } from "./lib/newThread";
import { requestedAgentProviderValidator, requestedReasoningEffortValidator, storedAgentProvider, storedReasoningEffort } from "./lib/projectSettings";

const modelArgs = {
  agentProvider: v.optional(requestedAgentProviderValidator),
  agentModel: v.optional(v.string()),
  agentReasoningEffort: v.optional(requestedReasoningEffortValidator),
};

export const create = mutation({
  args: { projectId: v.string(), name: v.string(), face: v.optional(v.string()), ...modelArgs },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const { projectId, name, face, ...model } = args;
    return await insertNewThread(ctx, authorId, await requireOwnedProject(ctx, projectId, authorId), {
      ...model,
      title: requirePilotName(name),
      pilot: {
        face: requirePilotFace(face ?? DEFAULT_PILOT_FACE),
        organizationId: await identityOrganizationId(ctx),
        automaticTurns: 0,
      },
    });
  },
});

export const promote = mutation({
  args: { threadId: v.string(), name: v.string(), face: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    if (thread.pilot || thread.pilotThreadId || thread.parentThreadId) {
      throw new ConvexError({ code: "THREAD_CANNOT_BE_PILOT", message: "Only a thread outside a crew can become a Pilot." });
    }
    const now = Date.now();
    await ctx.db.patch(thread._id, {
      title: requirePilotName(args.name),
      pilot: {
        face: requirePilotFace(args.face ?? DEFAULT_PILOT_FACE),
        organizationId: await identityOrganizationId(ctx),
        automaticTurns: 0,
      },
      pinnedAt: undefined,
      snoozedUntil: undefined,
      settledOverride: undefined,
      settledAt: undefined,
      updatedAt: now,
    });
    return null;
  },
});

export const demote = mutation({
  args: { threadId: v.string() },
  handler: async (ctx, args) => {
    const pilot = await requirePilot(ctx, args.threadId, await requireUserId(ctx));
    await releaseCrew(ctx, pilot);
    await deleteDriveData(ctx, pilot.authorId, pilotDrive(pilot.threadId));
    await ctx.db.patch(pilot._id, { pilot: undefined, updatedAt: Date.now() });
    return null;
  },
});

export const setArchived = mutation({
  args: { threadId: v.string(), archived: v.boolean() },
  handler: async (ctx, args) => {
    const pilot = await requirePilot(ctx, args.threadId, await requireUserId(ctx));
    if (args.archived && pilot.isLive) {
      throw new ConvexError({ code: "THREAD_IS_RUNNING", message: "A working Pilot cannot be archived." });
    }
    const now = Date.now();
    await ctx.db.patch(pilot._id, {
      pilot: { ...pilot.pilot, archivedAt: args.archived ? now : undefined, automaticTurns: 0 },
      updatedAt: now,
    });
    return null;
  },
});

export const addToCrew = mutation({
  args: { pilotThreadId: v.string(), threadId: v.string() },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const pilot = await requirePilot(ctx, args.pilotThreadId, authorId);
    const thread = await findOwnedThread(ctx, args.threadId, authorId);
    if (!thread || thread.pilot || thread.parentThreadId || thread.projectId !== pilot.projectId) {
      throw new ConvexError({
        code: "THREAD_CANNOT_JOIN_CREW",
        message: "A crew thread must be a regular thread in the Pilot's project.",
      });
    }
    if (thread.pilotThreadId === pilot.threadId) return null;
    const now = Date.now();
    if (thread.isLive || thread.currentRunId || (thread.runReservation && thread.runReservation.expiresAt > now)) {
      throw new ConvexError({
        code: "THREAD_IS_RUNNING",
        message: "Wait for the thread to finish its turn before adding it to a crew.",
      });
    }
    const active = (await crewOf(ctx, pilot)).filter((member) => crewMemberActive(member, now));
    if (!isThreadSettled(thread, now) && active.length >= MAX_CREW_THREADS) {
      throw new ConvexError({
        code: "CREW_FULL",
        message: `A crew can have ${MAX_CREW_THREADS} active threads. Release or archive finished threads first.`,
      });
    }
    await ctx.db.patch(thread._id, {
      pilotThreadId: pilot.threadId,
      crewReportAt: undefined,
      pinnedAt: undefined,
      snoozedUntil: undefined,
    });
    return null;
  },
});

export const removeFromCrew = mutation({
  args: { threadId: v.string() },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    if (thread.pilotThreadId) await ctx.db.patch(thread._id, { pilotThreadId: undefined, crewReportAt: undefined });
    return null;
  },
});

export const startCrewThread = mutation({
  args: {
    pilotThreadId: v.string(),
    title: v.string(),
    agentProvider: v.optional(requestedAgentProviderValidator),
    agentModel: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const pilot = await requirePilot(ctx, args.pilotThreadId, authorId);
    const now = Date.now();
    const active = (await crewOf(ctx, pilot)).filter((member) => crewMemberActive(member, now));
    if (active.length >= MAX_CREW_THREADS) {
      throw new ConvexError({
        code: "CREW_FULL",
        message: `A crew can have ${MAX_CREW_THREADS} active threads. Release or archive finished threads first.`,
      });
    }
    const ownModel = args.agentProvider === undefined && args.agentModel === undefined;
    const pilotHarness = storedAgentProvider(pilot.agentProvider);
    return await insertNewThread(ctx, authorId, await requireOwnedProject(ctx, pilot.projectId, authorId), {
      title: args.title,
      agentProvider: ownModel ? pilotHarness : args.agentProvider,
      agentModel: ownModel ? pilotHarness && pilot.agentModel : args.agentModel,
      agentReasoningEffort: ownModel && pilotHarness ? storedReasoningEffort(pilot.agentReasoningEffort) : undefined,
      pilotThreadId: pilot.threadId,
    });
  },
});

export const roster = query({
  args: { pilotThreadId: v.string(), includeProject: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const pilot = await requirePilot(ctx, args.pilotThreadId, authorId);
    const now = Date.now();
    const crew = (await crewOf(ctx, pilot)).map((thread) => crewSummary(thread, now));
    if (!args.includeProject) return { crew, others: [] };
    const project = await ctx.db
      .query("threads")
      .withIndex("by_author_project", (q) => q.eq("authorId", authorId).eq("projectId", pilot.projectId))
      .collect();
    return {
      crew,
      others: project
        .filter((thread) => !thread.pilot && !thread.parentThreadId && !thread.pilotThreadId)
        .filter((thread) => !isThreadSettled(thread, now))
        .map((thread) => crewSummary(thread, now)),
    };
  },
});

export const crewMember = query({
  args: { pilotThreadId: v.string(), threadId: v.string() },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const pilot = await requirePilot(ctx, args.pilotThreadId, authorId);
    const thread = await findOwnedThread(ctx, args.threadId, authorId);
    if (!thread || thread.pilotThreadId !== pilot.threadId) {
      throw new ConvexError({ code: "NOT_IN_CREW", message: "That thread is not in this Pilot's crew." });
    }
    return { projectId: thread.projectId, ...crewSummary(thread, Date.now()) };
  },
});

export const pendingReports = query({
  args: { pilotThreadId: v.string() },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const pilot = await findPilot(ctx, args.pilotThreadId, authorId);
    if (!pilot) return { status: "missing" as const };
    if (pilot.pilot.archivedAt) return { status: "archived" as const };
    if (pilotPaused(pilot.pilot)) return { status: "paused" as const };
    const now = Date.now();
    const reports = (await crewOf(ctx, pilot)).flatMap((thread) => thread.crewReportAt
      ? [{ ...crewSummary(thread, now), reportedAt: thread.crewReportAt }]
      : []);
    return {
      status: "ready" as const,
      pilot: { projectId: pilot.projectId, name: pilot.title },
      reports: reports.sort((left, right) => left.reportedAt - right.reportedAt),
    };
  },
});

export const restoreReports = mutation({
  args: {
    pilotThreadId: v.string(),
    messageId: v.string(),
    reports: v.array(v.object({ threadId: v.string(), reportedAt: v.number() })),
  },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const pilot = await requirePilot(ctx, args.pilotThreadId, authorId);
    const message = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.messageId))
      .unique();
    if (message?.threadId !== pilot.threadId) return null;
    for (const report of args.reports) {
      const thread = await findOwnedThread(ctx, report.threadId, authorId);
      if (thread?.pilotThreadId === pilot.threadId && thread.crewReportAt === undefined) {
        await ctx.db.patch(thread._id, { crewReportAt: report.reportedAt });
      }
    }
    await ctx.db.patch(pilot._id, {
      pilot: { ...pilot.pilot, automaticTurns: Math.max(0, pilot.pilot.automaticTurns - 1) },
    });
    return null;
  },
});

export const setNeedsYouInternal = internalMutation({
  args: { authorId: v.string(), pilotThreadId: v.string(), needsYou: v.number(), digestKey: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const pilot = await findPilot(ctx, args.pilotThreadId, args.authorId);
    const digest = await driveFile(ctx, args.authorId, pilotDrive(args.pilotThreadId), PILOT_DIGEST_FILE);
    if ((digest?.r2Key ?? null) !== args.digestKey) return null;
    if (pilot && (pilot.pilot.needsYou ?? 0) !== args.needsYou) {
      await ctx.db.patch(pilot._id, { pilot: { ...pilot.pilot, needsYou: args.needsYou } });
    }
    return null;
  },
});
