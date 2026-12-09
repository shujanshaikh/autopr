"use node";

import { Sandboxes } from "@autopr/agent/sandbox";
import { Context, Effect, Layer, Option } from "effect";

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { type ActionContext, runMutation, runQuery } from "./action";
import { asBoatOwner } from "./boatCredentials";
import type { BoatOAuth } from "./boatOAuth";
import type { ConvexFailure } from "./errors";

export class SandboxCostSync extends Context.Service<SandboxCostSync, {
  syncOne(sandboxId: string, finalize: boolean): Effect.Effect<boolean, ConvexFailure, ActionContext | BoatOAuth>;
}>()("@autopr/backend/SandboxCostSync") {
  static readonly layer: Layer.Layer<SandboxCostSync, never, Sandboxes> = Layer.effect(SandboxCostSync, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;

    const syncOne = Effect.fn("SandboxCostSync.syncOne")(function* (sandboxId: string, finalize: boolean) {
      const row: Doc<"sandboxCosts"> | null = yield* runQuery(internal.sandboxCosts.getBySandboxIdInternal, { sandboxId });
      if (!row) return false;
      if (row.status === "finalized") return true;
      if (finalize ? row.status !== "pending_finalization" : row.status !== "active") return false;

      return yield* Effect.gen(function* () {
        const usage = yield* sandboxes.usage(sandboxId).pipe(
          Effect.map(Option.some),
          Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeedNone),
        );
        yield* runMutation(internal.sandboxCosts.recordSyncSuccessInternal, Option.match(usage, {
          onSome: ({ dollars }) => ({ sandboxId, totalPrice: dollars, finalize: false }),
          onNone: () => ({ sandboxId, finalize: true }),
        }));
        return true;
      }).pipe(asBoatOwner(row.authorId), Effect.catchTag("SandboxError", (error) =>
        runMutation(internal.sandboxCosts.recordSyncFailureInternal, {
          sandboxId,
          error: error.message || "Sandbox cost sync failed.",
          finalize,
        }).pipe(Effect.as(false))));
    });

    return SandboxCostSync.of({ syncOne });
  }));
}
