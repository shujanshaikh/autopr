import { ConvexError } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

/** A persistence token that does not match, or whose run already ended and consumed it. */
export const AGENT_PERSISTENCE_GRANT_INVALID = "AGENT_PERSISTENCE_GRANT_INVALID";

type PersistenceGrantLookupCtx = Pick<QueryCtx | MutationCtx, "db">;

export async function sha256Hex(bytes: Uint8Array) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function hashAgentPersistenceToken(token: string) {
  return await sha256Hex(new TextEncoder().encode(token));
}

export async function requireAgentPersistenceGrant(
  ctx: PersistenceGrantLookupCtx,
  args: {
    threadId: string;
    assistantMessageId: string;
    tokenHash: string;
  },
): Promise<{ thread: Doc<"threads">; assistant: Doc<"messages"> }> {
  const assistant = await ctx.db
    .query("messages")
    .withIndex("by_message_id", (q) => q.eq("messageId", args.assistantMessageId))
    .unique();

  if (
    !assistant ||
    assistant.threadId !== args.threadId ||
    assistant.role !== "assistant" ||
    assistant.agentPersistenceTokenHash !== args.tokenHash
  ) {
    throw new ConvexError({ code: AGENT_PERSISTENCE_GRANT_INVALID });
  }

  const thread = await ctx.db
    .query("threads")
    .withIndex("by_thread_id", (q) => q.eq("threadId", args.threadId))
    .unique();

  if (
    !thread ||
    thread.projectId !== assistant.projectId ||
    thread.authorId !== assistant.authorId
  ) {
    throw new ConvexError({ code: AGENT_PERSISTENCE_GRANT_INVALID });
  }

  return { thread, assistant };
}

export async function requireAgentSessionPersistenceGrant(
  ctx: PersistenceGrantLookupCtx,
  args: {
    threadId: string;
    tokenHash: string;
  },
): Promise<{ thread: Doc<"threads"> }> {
  const thread = await ctx.db
    .query("threads")
    .withIndex("by_thread_id", (q) => q.eq("threadId", args.threadId))
    .unique();

  if (
    !thread ||
    !thread.agentSessionPersistenceTokenHashes?.includes(args.tokenHash)
  ) {
    throw new ConvexError({ code: AGENT_PERSISTENCE_GRANT_INVALID });
  }

  return { thread };
}
