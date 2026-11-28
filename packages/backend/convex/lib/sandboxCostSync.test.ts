import { SandboxError, SandboxNotFound, SandboxProviderFailure } from "@autopr/agent/sandbox";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { actionContext, fakeActionCtx, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { SandboxCostSync } from "./sandboxCostSync";

function setup(row: Record<string, unknown>, usage: () => Effect.Effect<{ seconds: number; dollars: number; running: boolean }, SandboxError>) {
  const ctx = fakeActionCtx((name) => name === "sandboxCosts:getBySandboxIdInternal" ? row : null);
  const layer = SandboxCostSync.layer.pipe(
    Layer.provide(fakeSandboxes({ overrides: { usage } }).layer),
    Layer.provideMerge(actionContext(ctx)),
  );
  const sync = (finalize = false) => SandboxCostSync.use((costs) => costs.syncOne("sandbox-1", finalize)).pipe(Effect.provide(layer));
  return { ctx, sync, args: () => ctx.runMutation.mock.calls[0]![1]! };
}

const failure = (reason: SandboxError["reason"]) => Effect.fail(new SandboxError({ sandboxId: "sandbox-1", reason }));

describe("Boat cost sync", () => {
  it.effect("records the sandbox's billed total from Boat", () => Effect.gen(function* () {
    const { ctx, sync, args } = setup({ sandboxId: "sandbox-1", status: "active" }, () =>
      Effect.succeed({ seconds: 600, dollars: 0.006, running: true }));
    expect(yield* sync()).toBe(true);
    expect(mutationNames(ctx)).toEqual(["sandboxCosts:recordSyncSuccessInternal"]);
    expect(args()).toEqual({ sandboxId: "sandbox-1", totalPrice: 0.006, finalize: false });
  }));

  it.effect("finalizes at the last known total once Boat no longer has the sandbox", () => Effect.gen(function* () {
    const { sync, args } = setup({ sandboxId: "sandbox-1", status: "active", latestTotalPrice: 0.2 }, () =>
      failure(new SandboxNotFound({ message: "not found" })));
    expect(yield* sync()).toBe(true);
    expect(args()).toEqual({ sandboxId: "sandbox-1", totalPrice: 0.2, finalize: true });
  }));

  it.effect("records a provider error as a sync failure", () => Effect.gen(function* () {
    const { ctx, sync, args } = setup({ sandboxId: "sandbox-1", status: "active" }, () =>
      failure(new SandboxProviderFailure({ message: "Boat request failed (500)" })));
    expect(yield* sync()).toBe(false);
    expect(mutationNames(ctx)).toEqual(["sandboxCosts:recordSyncFailureInternal"]);
    expect(args().error).toContain("500");
  }));

  it.effect("keeps a deleted row pending while Boat still has the sandbox", () => Effect.gen(function* () {
    const { sync, args } = setup({ sandboxId: "sandbox-1", status: "pending_finalization" }, () =>
      Effect.succeed({ seconds: 600, dollars: 0.006, running: true }));
    expect(yield* sync(true)).toBe(true);
    expect(args()).toEqual({ sandboxId: "sandbox-1", totalPrice: 0.006, finalize: false });
  }));

  it.effect("skips a row that is not due for this kind of sync", () => Effect.gen(function* () {
    const { ctx, sync } = setup({ sandboxId: "sandbox-1", status: "pending_finalization" }, () =>
      Effect.succeed({ seconds: 1, dollars: 1, running: false }));
    expect(yield* sync()).toBe(false);
    expect(ctx.runMutation).not.toHaveBeenCalled();
  }));
});
