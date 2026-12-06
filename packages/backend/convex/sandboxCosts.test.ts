import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { markPendingFinalizationInternal, recordSyncSuccessInternal } from "./sandboxCosts";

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
const markPending = handlerOf(markPendingFinalizationInternal);

describe("Boat sandbox costs", () => {
  afterEach(() => vi.useRealTimers());

  it("never lowers a cumulative total when an older usage read lands late", async () => {
    const { ctx, row } = costs({ status: "pending_finalization", latestTotalPrice: 0.45 });
    await recordSuccess(ctx, { sandboxId: "sandbox-1", totalPrice: 0.3, finalize: false });
    expect(row().latestTotalPrice).toBe(0.45);
    await recordSuccess(ctx, { sandboxId: "sandbox-1", finalize: true });
    expect(row()).toMatchObject({ status: "finalized", finalTotalPrice: 0.45 });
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
});
