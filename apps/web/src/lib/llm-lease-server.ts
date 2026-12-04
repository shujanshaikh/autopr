import "@tanstack/react-start/server-only";

import { ModelRouteError, routeHarnessModels } from "@autopr/agent";
import type { SandboxSession } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { hashAgentPersistenceToken } from "@autopr/backend/convex/lib/agentPersistence";
import { Duration, Effect, Schedule } from "effect";

import { ConvexServer } from "#/lib/convex-server";

export const LLM_LEASE_RENEW = Duration.minutes(2);

export function autoprAppUrl() {
  const production = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const base = process.env.AUTOPR_APP_URL?.trim() || (production ? `https://${production}` : undefined);
  return base?.replace(/\/+$/, "");
}

export function llmProxyUrl() {
  const base = autoprAppUrl();
  return base ? `${base}/api/llm` : undefined;
}

export const routeMachineModels = Effect.fn("routeMachineModels")(function* (session: SandboxSession, url = llmProxyUrl()) {
  if (!url) {
    return yield* new ModelRouteError({
      message: "Set AUTOPR_APP_URL to the web app's public URL: thread machines reach the model providers through it.",
    });
  }
  const token = yield* routeHarnessModels(session, url);
  return yield* Effect.promise(() => hashAgentPersistenceToken(token));
});

export const renewing = <E, R>(hold: Effect.Effect<unknown, E, R>) =>
  Effect.forkScoped(Effect.repeat(
    Effect.andThen(Effect.sleep(LLM_LEASE_RENEW), hold.pipe(
      Effect.catch((error) => Effect.logWarning("Could not renew the machine's model lease", error)),
    )),
    Schedule.forever,
  ));

export const withModelLease = Effect.fn("withModelLease")(function* (session: SandboxSession, lease: { threadId: string; holder: string }) {
  const convex = yield* ConvexServer;
  const tokenHash = yield* routeMachineModels(session);
  const hold = convex.mutation(api.llmLeases.hold, { ...lease, tokenHash });
  yield* Effect.acquireRelease(hold, () => convex.mutation(api.llmLeases.release, lease).pipe(
    Effect.catch((error) => Effect.logWarning("Could not release the machine's model lease", error)),
  ));
  yield* renewing(convex.mutation(api.llmLeases.hold, lease));
});
