import { v } from "convex/values";

import { internal } from "./_generated/api";
import { action, internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { hashAgentPersistenceToken, requireAgentPersistenceGrant } from "./lib/agentPersistence";
import { requireOwnedThread } from "./lib/auth";

export const LLM_LEASE_MS = 5 * 60_000;

const EXPIRED_BATCH = 200;

const usageValidator = v.object({ requests: v.number(), inputTokens: v.number(), outputTokens: v.number() });

type Lease = { threadId: string; holder: string };

const heldBy = (ctx: MutationCtx, lease: Lease) =>
  ctx.db.query("llmLeases")
    .withIndex("by_thread_holder", (q) => q.eq("threadId", lease.threadId).eq("holder", lease.holder))
    .collect();

async function holdLease(ctx: MutationCtx, { tokenHash, ...lease }: Lease & { authorId: string; tokenHash?: string }) {
  const expiresAt = Date.now() + LLM_LEASE_MS;
  const [current, ...stale] = await heldBy(ctx, lease);
  await Promise.all(stale.map((row) => ctx.db.delete(row._id)));
  if (current) {
    await ctx.db.patch(current._id, { expiresAt, ...(tokenHash ? { tokenHash } : {}) });
  } else if (tokenHash) {
    await ctx.db.insert("llmLeases", { ...lease, tokenHash, expiresAt, requests: 0, inputTokens: 0, outputTokens: 0 });
  }
  return null;
}

async function releaseLease(ctx: MutationCtx, lease: Lease) {
  const rows = await heldBy(ctx, lease);
  await Promise.all(rows.map((row) => ctx.db.delete(row._id)));
  return {
    requests: rows.reduce((sum, row) => sum + row.requests, 0),
    inputTokens: rows.reduce((sum, row) => sum + row.inputTokens, 0),
    outputTokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
  };
}

export const hold = mutation({
  args: { threadId: v.string(), holder: v.string(), tokenHash: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    return await holdLease(ctx, { ...args, authorId: thread.authorId });
  },
});

export const release = mutation({
  args: { threadId: v.string(), holder: v.string() },
  returns: usageValidator,
  handler: async (ctx, args) => {
    await requireOwnedThread(ctx, args.threadId);
    return await releaseLease(ctx, args);
  },
});

const grantArgs = { threadId: v.string(), assistantMessageId: v.string() };

export const holdFromAgentInternal = internalMutation({
  args: { ...grantArgs, tokenHash: v.string(), llmTokenHash: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { thread } = await requireAgentPersistenceGrant(ctx, args);
    return await holdLease(ctx, {
      threadId: thread.threadId,
      holder: args.assistantMessageId,
      authorId: thread.authorId,
      tokenHash: args.llmTokenHash,
    });
  },
});

export const holdFromAgent = action({
  args: { ...grantArgs, persistenceToken: v.string(), llmTokenHash: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { persistenceToken, ...args }): Promise<null> =>
    await ctx.runMutation(internal.llmLeases.holdFromAgentInternal, {
      ...args,
      tokenHash: await hashAgentPersistenceToken(persistenceToken),
    }),
});

export const releaseFromAgentInternal = internalMutation({
  args: { ...grantArgs, tokenHash: v.string() },
  returns: usageValidator,
  handler: async (ctx, args) => {
    const { thread } = await requireAgentPersistenceGrant(ctx, args);
    return await releaseLease(ctx, { threadId: thread.threadId, holder: args.assistantMessageId });
  },
});

export const releaseFromAgent = action({
  args: { ...grantArgs, persistenceToken: v.string() },
  returns: usageValidator,
  handler: async (ctx, { persistenceToken, ...args }): Promise<{ requests: number; inputTokens: number; outputTokens: number }> =>
    await ctx.runMutation(internal.llmLeases.releaseFromAgentInternal, {
      ...args,
      tokenHash: await hashAgentPersistenceToken(persistenceToken),
    }),
});

export const active = query({
  args: { tokenHash: v.string() },
  returns: v.union(v.null(), v.object({ authorId: v.string() })),
  handler: async (ctx, args) => {
    const now = Date.now();
    const leases = await ctx.db.query("llmLeases").withIndex("by_token_hash", (q) => q.eq("tokenHash", args.tokenHash)).collect();
    const live = leases.find((lease) => lease.expiresAt > now);
    return live ? { authorId: live.authorId } : null;
  },
});

export const recordUsage = mutation({
  args: { tokenHash: v.string(), inputTokens: v.number(), outputTokens: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const leases = await ctx.db.query("llmLeases").withIndex("by_token_hash", (q) => q.eq("tokenHash", args.tokenHash)).collect();
    await Promise.all(leases.filter((lease) => lease.expiresAt > now).map((lease) => ctx.db.patch(lease._id, {
      requests: lease.requests + 1,
      inputTokens: lease.inputTokens + Math.max(0, Math.trunc(args.inputTokens)),
      outputTokens: lease.outputTokens + Math.max(0, Math.trunc(args.outputTokens)),
    })));
    return null;
  },
});

export const deleteExpiredInternal = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const expired = await ctx.db.query("llmLeases").withIndex("by_expiry", (q) => q.lt("expiresAt", Date.now())).take(EXPIRED_BATCH);
    await Promise.all(expired.map((lease) => ctx.db.delete(lease._id)));
    return null;
  },
});
