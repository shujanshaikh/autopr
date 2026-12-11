"use node";

import { Sandboxes } from "@autopr/agent/sandbox";
import { isDockSandbox } from "@autopr/shared/dock";
import { v } from "convex/values";
import { Clock, Effect } from "effect";

import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { type ActionContext, runMutation, runQuery } from "./lib/action";
import type { ConvexFailure } from "./lib/errors";
import { asBoatOwner } from "./lib/boatCredentials";
import type { BoatOAuth } from "./lib/boatOAuth";
import { runNodeAction } from "./lib/nodeRuntime";
import { isMissingSandbox, THREAD_MACHINE_IDLE_DELETE_MS } from "./lib/threadMachine";

const IDLE_CLEANUP_BATCH = 50;

export const cleanupIdleThreadMachines: Effect.Effect<null, ConvexFailure, ActionContext | BoatOAuth | Sandboxes> = Effect.gen(function* () {
  const idleSince = (yield* Clock.currentTimeMillis) - THREAD_MACHINE_IDLE_DELETE_MS;
  const idle = yield* runQuery(internal.threads.listIdleThreadMachinesInternal, { idleSince, limit: IDLE_CLEANUP_BATCH });
  yield* Effect.forEach(idle, (machine) => Effect.gen(function* () {
    const { threadId } = machine;
    const key = { threadId, sandboxId: machine.sandboxId ?? undefined, idleSince };
    const defer = (activeAt?: number, attemptId?: string) =>
      runMutation(internal.threads.deferIdleThreadMachineDeletionInternal, { ...key, activeAt, attemptId });
    if (machine.sandboxId === null) {
      yield* defer();
      return;
    }
    const { sandboxId } = machine;
    if (isDockSandbox(sandboxId)) {
      yield* defer(yield* Clock.currentTimeMillis);
      return;
    }
    const status = yield* Sandboxes.use((sandboxes) => sandboxes.status(sandboxId)).pipe(
      Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeed({ status: "unknown" as const, rawState: "deleted" })),
      Effect.tapError(() => defer(idleSince - 1)),
    );
    const alreadyDeleting = isMissingSandbox(status.rawState);
    if (!alreadyDeleting && status.status !== "stopped") {
      yield* defer(yield* Clock.currentTimeMillis);
      return;
    }
    const attempt = { threadId, sandboxId, attemptId: crypto.randomUUID() };
    const claimed = yield* runMutation(internal.threads.claimIdleThreadMachineDeletionInternal, { ...attempt, idleSince });
    if (!claimed) {
      yield* defer(idleSince - 1);
      return;
    }
    if (!alreadyDeleting) {
      yield* Sandboxes.use((sandboxes) => sandboxes.delete(sandboxId)).pipe(
        Effect.tapError(() => defer(idleSince - 1, attempt.attemptId)),
      );
    }
    yield* runMutation(internal.threads.markThreadMachineDeletedInternal, attempt);
  }).pipe(
    asBoatOwner(machine.sandboxId === null ? undefined : machine.authorId),
    Effect.catch((error) => Effect.logWarning("Could not delete an idle thread machine", error)),
  ), {
    concurrency: 4,
    discard: true,
  });
  return null;
});

export const deleteIdleThreadMachines = internalAction({
  args: {},
  returns: v.null(),
  handler: (ctx): Promise<null> => runNodeAction(ctx, cleanupIdleThreadMachines),
});
