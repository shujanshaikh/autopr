import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { markPendingFinalizationInternal, recordSyncFailureInternal, recordSyncSuccessInternal } from "./sandboxCosts";

function costs(row: Record<string, unknown> = {}) {
  const { db, rows } = fakeDb({
    sandboxCosts: [{
      authorId: "author-1",
      projectId: "project-1",
      sandboxId: "sandbox-1",
      status: "active",
      sandboxCreatedAt: 0,
      finalizationAttempts: 0,
      createdAt: 0,
      updatedAt: 0,
      ...row,
    }],
  });
  return { ctx: { db, scheduler: { runAfter: vi.fn() } }, row: () => rows("sandboxCosts")[0]! };
}

const recordSuccess = handlerOf(recordSyncSuccessInternal);
const recordFailure = handlerOf(recordSyncFailureInternal);
const markPending = handlerOf(markPendingFinalizationInternal);

describe("Boat sandbox costs", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps Boat's running total and checks again in five minutes", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { ctx, row } = costs();
    await recordSuccess(ctx, { sandboxId: "sandbox-1", totalPrice: 0.42, finalize: false });
    expect(row()).toMatchObject({ status: "active", latestTotalPrice: 0.42, nextSyncAt: 1_300_000 });
  });

  it("finalizes a deleted sandbox at its last known total", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { ctx, row } = costs({ latestTotalPrice: 0.42 });
    await markPending(ctx, {
      authorId: "author-1",
      projectId: "project-1",
      sandboxId: "sandbox-1",
      sandboxCreatedAt: 0,
    });
    expect(row()).toMatchObject({ status: "pending_finalization", deletedAt: 1_000_000 });

    await recordSuccess(ctx, { sandboxId: "sandbox-1", totalPrice: 0.5, finalize: true });
    expect(row()).toMatchObject({ status: "finalized", finalTotalPrice: 0.5, nextSyncAt: undefined });
    await recordSuccess(ctx, { sandboxId: "sandbox-1", totalPrice: 9, finalize: false });
    expect(row().latestTotalPrice).toBe(0.5);
  });

  it("never lowers a cumulative total when an older usage read lands late", async () => {
    const { ctx, row } = costs({ status: "pending_finalization", latestTotalPrice: 0.45 });
    await recordSuccess(ctx, { sandboxId: "sandbox-1", totalPrice: 0.3, finalize: false });
    expect(row().latestTotalPrice).toBe(0.45);
    await recordSuccess(ctx, { sandboxId: "sandbox-1", finalize: true });
    expect(row()).toMatchObject({ status: "finalized", finalTotalPrice: 0.45 });
  });

  it("finalizes a sandbox Boat no longer knows at the total stored when the mutation runs", async () => {
    const { ctx, row } = costs({ latestTotalPrice: 0.3 });
    await recordSuccess(ctx, { sandboxId: "sandbox-1", finalize: true });
    expect(row()).toMatchObject({ status: "finalized", finalTotalPrice: 0.3 });
  });

  it("raises a total a racing sync finalized before the deletion recorded its last usage", async () => {
    const { ctx, row } = costs({ latestTotalPrice: 0.3 });
    await recordSuccess(ctx, { sandboxId: "sandbox-1", finalize: true });
    const deleted = { authorId: "author-1", projectId: "project-1", sandboxId: "sandbox-1", sandboxCreatedAt: 0 };
    await markPending(ctx, { ...deleted, latestTotalPrice: 0.45 });
    expect(row()).toMatchObject({ status: "finalized", finalTotalPrice: 0.45, latestTotalPrice: 0.45 });
    await markPending(ctx, { ...deleted, latestTotalPrice: 0.1 });
    expect(row().finalTotalPrice).toBe(0.45);
  });

  it("keeps a newer synced total when the deletion's usage read was older", async () => {
    const { ctx, row } = costs({ latestTotalPrice: 0.5 });
    await markPending(ctx, { authorId: "author-1", projectId: "project-1", sandboxId: "sandbox-1", sandboxCreatedAt: 0, latestTotalPrice: 0.4 });
    expect(row()).toMatchObject({ status: "pending_finalization", latestTotalPrice: 0.5 });
  });

  it("retries a failed finalization with backoff and stops after the window", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { ctx, row } = costs({ status: "pending_finalization", deletedAt: 1_000_000 });
    await recordFailure(ctx, { sandboxId: "sandbox-1", error: "Boat request failed (500)", finalize: true });
    expect(row()).toMatchObject({ syncError: "Boat request failed (500)", finalizationAttempts: 1, nextSyncAt: 1_060_000 });

    vi.setSystemTime(1_000_000 + 25 * 60 * 60_000);
    await recordFailure(ctx, { sandboxId: "sandbox-1", error: "still failing", finalize: true });
    expect(row().nextSyncAt).toBeUndefined();
  });
});
