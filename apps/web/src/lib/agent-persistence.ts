import { hashAgentPersistenceToken } from "@autopr/backend/convex/lib/agentPersistence";
import { nanoid } from "nanoid";

/** A per-run token for the worker and the hash Convex stores to verify it. */
export async function createAgentPersistenceGrant() {
  const token = nanoid(48);

  return {
    token,
    tokenHash: await hashAgentPersistenceToken(token),
  };
}
