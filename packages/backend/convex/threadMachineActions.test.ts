import { SandboxError, SandboxNotFound, SandboxRefused } from "@autopr/agent/sandbox";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vite-plus/test";

import { actionContext, fakeActionCtx, fakeBoatOAuth, fakeSandboxes, mutationNames } from "./lib/effect.test-helper";
import { cleanupIdleThreadMachines } from "./threadMachineActions";

const machine = {
  threadId: "thread-1",
  sandboxId: "machine-1",
  authorId: "owner-1",
  projectId: "project-1",
} as const;

const gone = () => Effect.fail(new SandboxError({ reason: new SandboxNotFound({ message: "not found" }) }));

describe("idle thread machine cleanup", () => {
  it.effect("releases the claim on provider failure and only forgets the machine on a successful retry", () => Effect.gen(function* () {
    const ctx = fakeActionCtx((name) => name === "threads:listIdleThreadMachinesInternal" ? [machine] : true);
    const deleteMachine = vi.fn().mockReturnValueOnce(Effect.fail(new SandboxError({
      reason: new SandboxRefused({ message: "Temporary delete failure" }),
    }))).mockReturnValueOnce(Effect.void);
    const { layer } = fakeSandboxes({ overrides: {
      delete: deleteMachine,
      status: () => Effect.succeed({ status: "stopped" }),
      usage: gone,
    } });
    const run = cleanupIdleThreadMachines.pipe(Effect.provide([actionContext(ctx), layer, fakeBoatOAuth()]));

    yield* run;
    expect(mutationNames(ctx)).toEqual([
      "threads:claimIdleThreadMachineDeletionInternal",
      "threads:deferIdleThreadMachineDeletionInternal",
    ]);
    const firstClaim = ctx.runMutation.mock.calls[0]?.[1];
    expect(ctx.runMutation.mock.calls[1]?.[1]).toMatchObject({
      sandboxId: machine.sandboxId, attemptId: firstClaim?.attemptId,
    });

    yield* run;
    expect(deleteMachine).toHaveBeenCalledTimes(2);
    expect(mutationNames(ctx).slice(-1)).toEqual(["threads:markThreadMachineDeletedInternal"]);
  }));

  it.effect("removes stale index entries, defers non-sleeping machines, and forgets missing ones", () => Effect.gen(function* () {
    const ctx = fakeActionCtx((name) => name === "threads:listIdleThreadMachinesInternal" ? [
      { threadId: "ghost", sandboxId: null },
      { ...machine, threadId: "active", sandboxId: "active" },
      ...["deleted", "destroyed", "destroying"].map((state) => ({ ...machine, threadId: state, sandboxId: state })),
    ] : true);
    const remove = vi.fn(() => Effect.void);
    const { layer } = fakeSandboxes({ overrides: {
      delete: remove,
      status: (sandboxId) => Effect.succeed({ status: "unknown", rawState: sandboxId === "active" ? "error" : sandboxId }),
      usage: gone,
    } });

    yield* cleanupIdleThreadMachines.pipe(Effect.provide([actionContext(ctx), layer, fakeBoatOAuth()]));
    const calls = ctx.runMutation.mock.calls.map(([, args], index) => ({ name: mutationNames(ctx)[index], args }));
    const deferred = calls.filter((call) => call.name === "threads:deferIdleThreadMachineDeletionInternal").map((call) => call.args);
    expect(deferred).toEqual(expect.arrayContaining([
      expect.objectContaining({ threadId: "ghost", activeAt: undefined }),
      expect.objectContaining({ threadId: "active", activeAt: expect.any(Number) }),
    ]));
    const forgotten = calls.filter((call) => call.name === "threads:markThreadMachineDeletedInternal").map((call) => call.args?.sandboxId);
    expect(forgotten).toHaveLength(3);
    expect(forgotten).toEqual(expect.arrayContaining(["deleted", "destroyed", "destroying"]));
    expect(remove).not.toHaveBeenCalled();
  }));
});
