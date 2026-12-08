import { ConvexError, v } from "convex/values";

import type { Doc } from "./_generated/dataModel";
import { mutation, type MutationCtx, query, type QueryCtx } from "./_generated/server";
import { findOwnedThread, requireOwnedThread, requireUserId } from "./lib/auth";
import {
  AUTOMATION_CLAIM_LIMIT,
  AUTOMATION_EXPIRY_GRACE_MS,
  AUTOMATION_PROMPT_RETRY_MS,
  AUTOMATION_PROMPT_WINDOW_MS,
  AUTOMATION_UNFINISHED_RETRY_MS,
  automationRunValidator,
  boundedAutomationRun,
  KEPT_AUTOMATION_RUNS,
  MAX_AUTOMATION_CODE_LENGTH,
  MAX_AUTOMATION_FAILURES,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_AUTOMATION_PROMPTS_PER_DAY,
  MAX_AUTOMATIONS_PER_THREAD,
  nextAutomationRun,
  parseAutomationSchedule,
} from "./lib/automation";
import { requireServer } from "./lib/serverIdentity";

async function findAutomation(ctx: QueryCtx | MutationCtx, automationId: string) {
  const authorId = await requireUserId(ctx);
  const automation = await ctx.db
    .query("automations")
    .withIndex("by_automation_id", (q) => q.eq("automationId", automationId))
    .unique();
  return automation?.authorId === authorId ? automation : null;
}

async function requireAutomation(ctx: MutationCtx, automationId: string, projectId?: string) {
  const automation = await findAutomation(ctx, automationId);
  if (!automation || (projectId !== undefined && automation.projectId !== projectId)) {
    throw new ConvexError({ code: "AUTOMATION_NOT_FOUND", message: "That automation does not exist." });
  }
  return automation;
}

function threadArchived(thread: Doc<"threads">) {
  return thread.settledOverride === "settled" || thread.pilot?.archivedAt !== undefined;
}

async function findRunnable(ctx: QueryCtx | MutationCtx, args: { automationId: string; revision: number }) {
  const automation = await findAutomation(ctx, args.automationId);
  if (!automation || automation.revision !== args.revision || automation.status !== "active") return null;
  const thread = await findOwnedThread(ctx, automation.threadId, automation.authorId);
  return thread && !threadArchived(thread) ? automation : null;
}

function recentPrompts(automation: Doc<"automations">) {
  return automation.promptedAt.filter((at) => at > Date.now() - AUTOMATION_PROMPT_WINDOW_MS);
}

export const list = query({
  args: { projectId: v.optional(v.string()), threadId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const { projectId, threadId } = args;
    const automations = threadId
      ? await ctx.db.query("automations").withIndex("by_thread", (q) => q.eq("threadId", threadId)).collect()
      : projectId
        ? await ctx.db.query("automations").withIndex("by_project", (q) => q.eq("projectId", projectId)).collect()
        : await ctx.db.query("automations").withIndex("by_author", (q) => q.eq("authorId", authorId)).collect();
    return await Promise.all(automations.filter((automation) => automation.authorId === authorId).map(async (automation) => {
      const thread = await findOwnedThread(ctx, automation.threadId, authorId);
      return {
        automationId: automation.automationId,
        threadId: automation.threadId,
        projectId: automation.projectId,
        threadTitle: thread?.title ?? "Untitled conversation",
        threadArchived: thread ? threadArchived(thread) : true,
        name: automation.name,
        trigger: automation.trigger,
        timezone: automation.timezone,
        code: automation.code,
        status: automation.status,
        nextRunAt: automation.nextRunAt,
        pausedReason: automation.pausedReason,
        waiting: automation.pending !== undefined,
        runs: automation.runs,
      };
    }));
  },
});

export const create = mutation({
  args: {
    threadId: v.string(),
    name: v.string(),
    code: v.string(),
    at: v.optional(v.string()),
    every: v.optional(v.string()),
    cron: v.optional(v.string()),
    tz: v.optional(v.string()),
    expires: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const name = args.name.trim();
    if (!name || name.length > MAX_AUTOMATION_NAME_LENGTH || !args.code.trim() || args.code.length > MAX_AUTOMATION_CODE_LENGTH) {
      throw new ConvexError({ code: "INVALID_AUTOMATION", message: "An automation needs a short name and code." });
    }
    const now = Date.now();
    const schedule = parseAutomationSchedule(args, now);
    const existing = await ctx.db.query("automations").withIndex("by_thread", (q) => q.eq("threadId", thread.threadId)).collect();
    if (existing.filter((automation) => automation.status !== "done").length >= MAX_AUTOMATIONS_PER_THREAD) {
      throw new ConvexError({
        code: "TOO_MANY_AUTOMATIONS",
        message: `A thread can have ${MAX_AUTOMATIONS_PER_THREAD} automations. Delete one first.`,
      });
    }
    const automationId = crypto.randomUUID();
    await ctx.db.insert("automations", {
      ...schedule,
      automationId,
      threadId: thread.threadId,
      projectId: thread.projectId,
      authorId: thread.authorId,
      name,
      code: args.code,
      status: "active",
      revision: 1,
      state: "null",
      runCount: 0,
      failures: 0,
      promptedAt: [],
      runs: [],
    });
    return { automationId, nextRunAt: schedule.nextRunAt };
  },
});

export const remove = mutation({
  args: { automationId: v.string(), projectId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const automation = await requireAutomation(ctx, args.automationId, args.projectId);
    await ctx.db.delete(automation._id);
    return automation.name;
  },
});

export const setActive = mutation({
  args: { automationId: v.string(), projectId: v.optional(v.string()), active: v.boolean() },
  handler: async (ctx, args) => {
    const automation = await requireAutomation(ctx, args.automationId, args.projectId);
    const { name } = automation;
    if (automation.status === "done") throw new ConvexError({ code: "AUTOMATION_DONE", message: `"${name}" has ended. Create it again to run it.` });
    if ((automation.status === "active") === args.active) return { name, nextRunAt: automation.nextRunAt };
    const now = Date.now();
    const scheduled = automation.pending ? now : nextAutomationRun(automation, now) ?? (automation.trigger.type === "at" ? now : undefined);
    const nextRunAt = args.active ? scheduled : undefined;
    await ctx.db.patch(automation._id, {
      status: !args.active ? "paused" : nextRunAt === undefined ? "done" : "active",
      nextRunAt,
      revision: automation.revision + 1,
      pausedReason: undefined,
      failures: 0,
      promptedAt: [],
    });
    return { name, nextRunAt };
  },
});

export const runNow = mutation({
  args: { automationId: v.string() },
  handler: async (ctx, args) => {
    const automation = await requireAutomation(ctx, args.automationId);
    if (automation.status === "active") await ctx.db.patch(automation._id, { nextRunAt: Date.now() });
    return null;
  },
});

export const claimDue = mutation({
  args: {},
  handler: async (ctx) => {
    await requireServer(ctx);
    const now = Date.now();
    const due = await ctx.db
      .query("automations")
      .withIndex("by_next_run", (q) => q.gt("nextRunAt", 0).lt("nextRunAt", now + 1))
      .take(AUTOMATION_CLAIM_LIMIT);
    const expired = (automation: Doc<"automations">) =>
      automation.expiresAt !== undefined && now > automation.expiresAt + AUTOMATION_EXPIRY_GRACE_MS;
    for (const automation of due) {
      await ctx.db.patch(automation._id, expired(automation) ? { status: "done", nextRunAt: undefined, pending: undefined } : {
        nextRunAt: automation.pending
          ? now + AUTOMATION_PROMPT_RETRY_MS
          : nextAutomationRun(automation, now) ?? now + AUTOMATION_UNFINISHED_RETRY_MS,
      });
    }
    return {
      more: due.length === AUTOMATION_CLAIM_LIMIT,
      wakes: due.filter((automation) => !expired(automation)).map(({ automationId, authorId, revision }) => ({ automationId, authorId, revision })),
    };
  },
});

export const forRun = query({
  args: { automationId: v.string(), revision: v.number() },
  handler: async (ctx, args) => {
    const automation = await findRunnable(ctx, args);
    if (!automation) return null;
    const { threadId, projectId, name, code, state, runCount, pending } = automation;
    return { threadId, projectId, name, code, state, runCount, pending };
  },
});

export const mayPrompt = mutation({
  args: { automationId: v.string(), revision: v.number() },
  handler: async (ctx, args) => {
    const automation = await findRunnable(ctx, args);
    if (!automation) return false;
    if (recentPrompts(automation).length < MAX_AUTOMATION_PROMPTS_PER_DAY) return true;
    await ctx.db.patch(automation._id, {
      status: "paused",
      nextRunAt: undefined,
      pausedReason: `It sent ${MAX_AUTOMATION_PROMPTS_PER_DAY} prompts within 24 hours.`,
    });
    return false;
  },
});

const runArgs = { automationId: v.string(), revision: v.number() };

export const holdPrompt = mutation({
  args: { ...runArgs, prompt: v.string(), done: v.boolean(), state: v.string() },
  handler: async (ctx, args) => {
    const automation = await findAutomation(ctx, args.automationId);
    if (!automation || automation.revision !== args.revision || automation.status !== "active") return null;
    await ctx.db.patch(automation._id, {
      pending: { prompt: args.prompt, done: args.done },
      state: args.state,
      nextRunAt: Date.now() + AUTOMATION_PROMPT_RETRY_MS,
    });
    return null;
  },
});

export const finishRun = mutation({
  args: { ...runArgs, run: automationRunValidator, state: v.optional(v.string()), done: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const automation = await findAutomation(ctx, args.automationId);
    if (!automation || automation.revision !== args.revision) return null;
    const now = Date.now();
    const failed = args.run.outcome === "failed";
    const failures = failed ? automation.failures + 1 : 0;
    const pending = failed ? automation.pending : undefined;
    const exhausted = failures >= MAX_AUTOMATION_FAILURES;
    const nextRunAt = pending ? now + AUTOMATION_PROMPT_RETRY_MS : nextAutomationRun(automation, now);
    const status = automation.status !== "active"
      ? automation.status
      : args.done || nextRunAt === undefined ? "done" : exhausted ? "paused" : "active";
    await ctx.db.patch(automation._id, {
      runs: [boundedAutomationRun(args.run), ...automation.runs].slice(0, KEPT_AUTOMATION_RUNS),
      runCount: automation.runCount + 1,
      revision: automation.revision + 1,
      failures,
      pending,
      status,
      nextRunAt: status === "active" ? nextRunAt : undefined,
      ...(status === "paused" && exhausted ? { pausedReason: `It failed ${failures} times in a row.` } : {}),
      ...(args.run.outcome === "prompted" ? { promptedAt: [...recentPrompts(automation), now] } : {}),
      ...(args.state === undefined ? {} : { state: args.state }),
    });
    return null;
  },
});
