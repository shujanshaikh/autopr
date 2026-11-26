import { getFunctionName } from "convex/server";
import { Sandbox, SandboxNotFoundError } from "e2b";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { handlerOf } from "./lib/fakeDb.test-helper";
import { syncOneSandboxCost } from "./sandboxCostActions";

vi.mock("e2b", () => ({
  Sandbox: { getInfo: vi.fn() },
  SandboxNotFoundError: class extends Error {},
}));

const sync = handlerOf(syncOneSandboxCost);

describe("E2B cost sync provider failures", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it.each([true, false])("treats only a confirmed sandbox 404 as deletion: %s", async (notFound) => {
    vi.stubEnv("E2B_API_KEY", "test-key");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([])));
    vi.mocked(Sandbox).getInfo.mockRejectedValue(notFound
      ? new SandboxNotFoundError("gone") : new Error("E2B request failed (500)"));
    const ctx = {
      runQuery: vi.fn().mockResolvedValue({ sandboxId: "sandbox-1", sandboxProvider: "e2b", status: "active" }),
      runMutation: vi.fn(),
    };
    const synced = await sync(ctx, { sandboxId: "sandbox-1", finalize: false });
    const [reference, args] = ctx.runMutation.mock.calls[0]!;
    if (notFound) {
      // A 404 is usage history with no live snapshot, not a sync failure.
      expect(getFunctionName(reference)).toBe("sandboxCosts:recordE2BUsageInternal");
      expect(args.snapshot).toBeNull();
    } else {
      expect(getFunctionName(reference)).toBe("sandboxCosts:recordSyncFailureInternal");
      expect(args.error).toContain("500");
      expect(synced).toBe(false);
    }
  });
});
