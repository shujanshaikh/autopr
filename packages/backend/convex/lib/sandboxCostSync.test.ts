import { SandboxError, SandboxProviderFailure } from "@autopr/agent/sandbox";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";

import { actionContext, fakeActionCtx, fakeE2BSandboxes, fakeHttpClient, mutationNames, testConfig } from "./effect.test-helper";
import { E2BLifecycleEvents } from "./e2bUsage";
import { DaytonaAnalytics, SandboxCostSync } from "./sandboxCostSync";

function setup(options: {
  row: Record<string, unknown>;
  info?: Parameters<typeof fakeE2BSandboxes>[0];
  respond?: (url: URL) => Response;
  env?: Record<string, string>;
}) {
  const ctx = fakeActionCtx((name) => name === "sandboxCosts:getBySandboxIdInternal" ? options.row : true);
  const providers = Layer.mergeAll(
    fakeE2BSandboxes(options.info ?? (() => Effect.succeedNone)),
    E2BLifecycleEvents.layer,
    DaytonaAnalytics.layer,
  ).pipe(
    Layer.provide(fakeHttpClient(options.respond ?? (() => Response.json([])))),
    Layer.provide(testConfig({ E2B_API_KEY: "test-key", ...options.env })),
  );
  const layer = SandboxCostSync.layer.pipe(Layer.provide(providers), Layer.provideMerge(actionContext(ctx)));
  const sync = (finalize = false) =>
    SandboxCostSync.use((costs) => costs.syncOne("sandbox-1", finalize)).pipe(Effect.provide(layer));
  return { ctx, sync };
}

const mutationArgs = (ctx: ReturnType<typeof fakeActionCtx>) => ctx.runMutation.mock.calls[0]![1]!;

describe("E2B cost sync provider failures", () => {
  it.effect("records a deleted sandbox as usage history, not a sync failure", () => Effect.gen(function* () {
    const { ctx, sync } = setup({ row: { sandboxId: "sandbox-1", sandboxProvider: "e2b", status: "active" } });
    yield* sync();
    // A 404 is usage history with no live snapshot, not a sync failure.
    expect(mutationNames(ctx)).toEqual(["sandboxCosts:recordE2BUsageInternal"]);
    expect(mutationArgs(ctx)).toMatchObject({ snapshot: null, events: [] });
  }));

  it.effect("records a provider error as a sync failure", () => Effect.gen(function* () {
    const { ctx, sync } = setup({
      row: { sandboxId: "sandbox-1", sandboxProvider: "e2b", status: "active" },
      info: () => Effect.fail(new SandboxError({
        provider: "e2b",
        reason: new SandboxProviderFailure({ message: "E2B request failed (500)" }),
      })),
    });
    expect(yield* sync()).toBe(false);
    expect(mutationNames(ctx)).toEqual(["sandboxCosts:recordSyncFailureInternal"]);
    expect(mutationArgs(ctx).error).toContain("500");
  }));

  it.effect("records the live metering snapshot", () => Effect.gen(function* () {
    const { ctx, sync } = setup({
      row: { sandboxId: "sandbox-1", sandboxProvider: "e2b", status: "active" },
      info: () => Effect.succeed(Option.some({
        cpuCount: 2,
        memoryMB: 512,
        startedAt: new Date(1_000),
        endAt: new Date(2_000),
        state: "running",
      } as never)),
    });
    yield* sync();
    expect(mutationArgs(ctx).snapshot).toEqual({ cpuCount: 2, memoryMB: 512, startedAt: 1_000, endAt: 2_000, running: true });
  }));
});

describe("Daytona cost sync", () => {
  const row = { sandboxId: "sandbox-1", sandboxProvider: "daytona", status: "active", sandboxCreatedAt: 0 };
  const analyticsEnv = {
    DAYTONA_ANALYTICS_API_URL: "https://analytics.test/api",
    DAYTONA_ORGANIZATION_ID: "org 1",
    DAYTONA_API_KEY: "daytona-key",
  };

  it.effect("reads the sandbox's total from a keyed payload", () => Effect.gen(function* () {
    const urls: URL[] = [];
    const { ctx, sync } = setup({
      row,
      env: analyticsEnv,
      respond: (url) => {
        urls.push(url);
        return Response.json({ items: [{ sandbox_id: "other", total_price: 9 }, { sandbox_id: "sandbox-1", total_price: 1.5 }] });
      },
    });
    expect(yield* sync()).toBe(true);
    expect(urls[0]!.pathname).toBe("/api/organization/org%201/usage/sandbox");
    expect(urls[0]!.searchParams.get("from")).toBe("1970-01-01T00:00:00.000Z");
    expect(mutationNames(ctx)).toEqual(["sandboxCosts:recordSyncSuccessInternal"]);
    expect(mutationArgs(ctx)).toMatchObject({ totalPrice: 1.5, finalize: false });
  }));

  it.effect("records missing analytics settings as a sync failure", () => Effect.gen(function* () {
    const { ctx, sync } = setup({ row });
    expect(yield* sync()).toBe(false);
    expect(mutationArgs(ctx).error).toContain("DAYTONA_ANALYTICS_API_URL");
  }));

  it.effect("skips a row that is not due for this kind of sync", () => Effect.gen(function* () {
    const { ctx, sync } = setup({ row: { ...row, status: "pending_finalization" } });
    expect(yield* sync()).toBe(false);
    expect(ctx.runMutation).not.toHaveBeenCalled();
  }));
});
