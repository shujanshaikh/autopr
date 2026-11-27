import { hashAgentPersistenceToken } from "@autopr/backend/convex/lib/agentPersistence";
import { Effect } from "effect";
import { nanoid } from "nanoid";

/** A per-run token for the worker and the hash Convex stores to verify it. */
export const createAgentPersistenceGrant = Effect.suspend(() => {
  const token = nanoid(48);
  return Effect.map(Effect.promise(() => hashAgentPersistenceToken(token)), (tokenHash) => ({ token, tokenHash }));
});
