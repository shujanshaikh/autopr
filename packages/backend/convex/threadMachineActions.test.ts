import { SandboxError, SandboxRefused } from "@autopr/agent/sandbox";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

import { ClientError } from "./lib/errors";
import { actionContext, fakeActionCtx, fakeBoatOAuth, fakeSandboxes, mutationNames } from "./lib/effect.test-helper";
import { ThreadWorkspaces } from "./lib/threadWorkspaces";
import { cleanupIdleThreadMachines, cleanupMergedThreadMachine } from "./threadMachineActions";

const machine = {
  threadId: "thread-1",
  sandboxId: "machine-1",
  authorId: "owner-1",
  projectId: "project-1",
  idleSince: 1_000,
} as const;

describe("idle thread machine cleanup", () => {
  it.effect("releases the claim on provider failure and only forgets the machine on a successful retry", () => Effect.gen(function* () {
    const ctx = fakeActionCtx((name) => name === "threads:listIdleThreadMachinesInternal" ? [machine] : true);
    const deleteMachine = vi.fn().mockReturnValueOnce(Effect.fail(new SandboxError({
      reason: new SandboxRefused({ message: "Temporary delete failure" }),
    }))).mockReturnValueOnce(Effect.void);
    const { layer } = fakeSandboxes({ overrides: {
      delete: deleteMachine,
      status: () => Effect.succeed({ status: "stopped" }),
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
      { threadId: "ghost", sandboxId: null, idleSince: 1_000 },
      { ...machine, threadId: "active", sandboxId: "active" },
      ...["deleted", "destroyed", "destroying"].map((state) => ({ ...machine, threadId: state, sandboxId: state })),
    ] : true);
    const remove = vi.fn(() => Effect.void);
    const { layer } = fakeSandboxes({ overrides: {
      delete: remove,
      status: (sandboxId) => Effect.succeed({ status: "unknown", rawState: sandboxId === "active" ? "error" : sandboxId }),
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

describe("merged thread machine cleanup", () => {
  const merged = {
    threadId: "thread-1", sandboxId: "machine-1", authorId: "owner-1", projectId: "project-1",
    headSha: "abc", mergedAt: 1, retryUntil: 24 * 60 * 60_000,
  };
  const busy = new ClientError({ code: "THREAD_MACHINE_UNAVAILABLE" });

  const run = (options: { unused?: boolean; fails?: ClientError; retryUntil?: number }) => Effect.gen(function* () {
    const ctx = fakeActionCtx(() => options.unused ?? true);
    const deleteMerged = vi.fn(() => options.fails ? Effect.fail(options.fails) : Effect.void);
    yield* cleanupMergedThreadMachine({ ...merged, retryUntil: options.retryUntil ?? merged.retryUntil }).pipe(
      Effect.provide([actionContext(ctx), Layer.mock(ThreadWorkspaces)({ deleteMerged }), fakeBoatOAuth()]),
    );
    return { deleteMerged, retries: ctx.scheduler.runAfter.mock.calls.length };
  });

  it.effect("deletes the machine the pull request was merged from", () => Effect.gen(function* () {
    const { deleteMerged, retries } = yield* run({});
    expect(deleteMerged).toHaveBeenCalledExactlyOnceWith(
      { authorId: "owner-1", projectId: "project-1", threadId: "thread-1" }, { sandboxId: "machine-1", headSha: "abc" });
    expect(retries).toBe(0);
  }));

  it.effect("leaves a machine alone once the thread is used after the merge", () => Effect.gen(function* () {
    const { deleteMerged, retries } = yield* run({ unused: false });
    expect(deleteMerged).not.toHaveBeenCalled();
    expect(retries).toBe(0);
  }));

  it.effect("tries again while the machine is busy, but not forever, and never for unpushed work", () => Effect.gen(function* () {
    expect((yield* run({ fails: busy })).retries).toBe(1);
    expect((yield* run({ fails: busy, retryUntil: 0 })).retries).toBe(0);
    expect((yield* run({ fails: new ClientError({ code: "THREAD_WORKTREE_DIRTY" }) })).retries).toBe(0);
  }));
});
