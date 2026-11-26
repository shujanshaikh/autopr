import { getFunctionName } from "convex/server";
import { getE2BSandboxInfo } from "@autopr/agent/sandbox";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { handlerOf } from "./lib/fakeDb.test-helper";
import { syncOneSandboxCost } from "./sandboxCostActions";

vi.mock("@autopr/agent/sandbox", () => ({ getE2BSandboxInfo: vi.fn() }));

const sync = handlerOf(syncOneSandboxCost);

describe("E2B cost sync provider failures", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it.each([true, false])("records a deleted sandbox as usage history, not a sync failure: %s", async (notFound) => {
    vi.stubEnv("E2B_API_KEY", "test-key");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([])));
    if (notFound) vi.mocked(getE2BSandboxInfo).mockResolvedValue(null);
    else vi.mocked(getE2BSandboxInfo).mockRejectedValue(new Error("E2B request failed (500)"));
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
