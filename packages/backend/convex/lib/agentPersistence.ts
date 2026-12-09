import { Effect } from "effect";

import { ClientError } from "./errors";
import { dbRead } from "./functions";

export const AGENT_PERSISTENCE_GRANT_INVALID = "AGENT_PERSISTENCE_GRANT_INVALID";

export const sha256Hex = (bytes: Uint8Array) => Effect.promise(() => {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return crypto.subtle.digest("SHA-256", buffer);
}).pipe(Effect.map((digest) => Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")));

export const hashAgentPersistenceToken = (token: string) => sha256Hex(new TextEncoder().encode(token));

const grantInvalid = () => new ClientError({ code: AGENT_PERSISTENCE_GRANT_INVALID });

export const requireAgentPersistenceGrant = Effect.fnUntraced(function* (args: {
  threadId: string;
  assistantMessageId: string;
  tokenHash: string;
}) {
  const assistant = yield* dbRead((db) =>
    db.query("messages").withIndex("by_message_id", (q) => q.eq("messageId", args.assistantMessageId)).unique());
  if (
    !assistant ||
    assistant.threadId !== args.threadId ||
    assistant.role !== "assistant" ||
    assistant.agentPersistenceTokenHash !== args.tokenHash
  ) {
    return yield* grantInvalid();
  }

  const thread = yield* dbRead((db) =>
    db.query("threads").withIndex("by_thread_id", (q) => q.eq("threadId", args.threadId)).unique());
  if (!thread || thread.projectId !== assistant.projectId || thread.authorId !== assistant.authorId) {
    return yield* grantInvalid();
  }

  return { thread, assistant };
});
