import { compactSubAgentParts } from "@autopr/shared/sub-agent";
import type { UIMessage } from "ai";
import { v } from "convex/values";
import { Clock, Effect } from "effect";

import { internal } from "./_generated/api";
import { action, internalMutation, query } from "./_generated/server";
import { runMutation } from "./lib/action";
import { hashAgentPersistenceToken, requireAgentPersistenceGrant } from "./lib/agentPersistence";
import { findOwnedProject, findOwnedThread } from "./lib/auth";
import { currentIdentity, dbRead, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { runDefaultAction } from "./lib/runtime";

const statusValidator = v.union(v.literal("running"), v.literal("completed"), v.literal("failed"));

const findSubAgent = (threadId: string, toolCallId: string) =>
  dbRead((db) => db
    .query("subAgents")
    .withIndex("by_thread_tool_call", (q) => q.eq("threadId", threadId).eq("toolCallId", toolCallId))
    .first());

export const get = query({
  args: {
    threadId: v.string(),
    toolCallId: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) return null;
    const thread = yield* findOwnedThread(args.threadId, identity.subject);
    if (!thread || !(yield* findOwnedProject(thread.projectId, identity.subject))) return null;
    const subAgent = yield* findSubAgent(args.threadId, args.toolCallId);
    return subAgent
      ? {
          toolCallId: subAgent.toolCallId,
          runId: subAgent.runId,
          description: subAgent.description,
          status: subAgent.status,
          parts: subAgent.parts as UIMessage["parts"],
          omittedParts: subAgent.omittedParts,
          updatedAt: subAgent.updatedAt,
        }
      : null;
  })),
});

export const saveFromAgentInternal = internalMutation({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    tokenHash: v.string(),
    runId: v.string(),
    toolCallId: v.string(),
    description: v.string(),
    status: statusValidator,
    parts: v.array(v.any()),
    omittedParts: v.number(),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { thread, assistant } = yield* requireAgentPersistenceGrant(args);
    const now = yield* Clock.currentTimeMillis;
    const existing = yield* findSubAgent(thread.threadId, args.toolCallId);
    const fields = {
      description: args.description,
      status: args.status,
      parts: args.parts,
      omittedParts: args.omittedParts,
      runId: args.runId,
      updatedAt: now,
    };
    if (existing) {
      if (existing.assistantMessageId !== assistant.messageId) return null;
      if (existing.status !== "running" && args.status === "running") return null;
      yield* dbWrite((db) => db.patch(existing._id, fields));
      return null;
    }
    yield* dbWrite((db) => db.insert("subAgents", {
      ...fields,
      threadId: thread.threadId,
      projectId: thread.projectId,
      authorId: thread.authorId,
      assistantMessageId: assistant.messageId,
      toolCallId: args.toolCallId,
      createdAt: now,
    }));
    return null;
  })),
});

export const saveFromAgent = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    persistenceToken: v.string(),
    runId: v.string(),
    toolCallId: v.string(),
    description: v.string(),
    status: statusValidator,
    parts: v.array(v.any()),
  },
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const { parts, omitted } = compactSubAgentParts(args.parts as UIMessage["parts"]);
    return yield* runMutation(internal.subAgents.saveFromAgentInternal, {
      threadId: args.threadId,
      assistantMessageId: args.assistantMessageId,
      tokenHash: yield* hashAgentPersistenceToken(args.persistenceToken),
      runId: args.runId,
      toolCallId: args.toolCallId,
      description: args.description,
      status: args.status,
      parts,
      omittedParts: omitted,
    });
  })),
});
