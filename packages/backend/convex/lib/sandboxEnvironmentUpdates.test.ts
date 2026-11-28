import { DaytonaClient, DaytonaSandboxes } from "@autopr/agent/sandbox";
import { assert, describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { vi } from "vite-plus/test";

import { ClientError } from "./errors";
import { actionContext, fakeActionCtx, fakeHandle, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { E2BSecrets, EnvironmentProviderError, SandboxEnvironmentUpdates } from "./sandboxEnvironmentUpdates";

const project = {
  sandboxId: "sandbox-1",
  sandboxProvider: "e2b",
  repoFullName: "owner/repo",
  sandboxSecrets: [{ envName: "TOKEN", secretId: "old-secret", secretName: "old-token", hosts: [], updatedAt: 0 }],
  sandboxEnvironmentVariables: [],
  threadSandboxIds: ["thread-machine-1"],
};

function environmentCtx(failing: Record<string, Error> = {}) {
  return fakeActionCtx((name) => {
    if (failing[name]) throw failing[name];
    if (name.includes("getSandboxEnvironment") || name.includes("acquireSandboxEnvironmentUpdate")) return project;
    if (name.includes("renewSandboxEnvironmentUpdate")) return true;
    return null;
  });
}

const providerError = (message: string) => new EnvironmentProviderError({ message, cause: new Error(message) });

function setup(options: {
  ctx: ReturnType<typeof environmentCtx>;
  create?: E2BSecrets["Service"]["create"];
  destroy?: E2BSecrets["Service"]["destroy"];
}) {
  const write = vi.fn(async (_path: string, _data: string) => undefined);
  const sandboxes = fakeSandboxes({ handle: fakeHandle({ provider: "e2b" }), sdk: { files: { write } } as never });
  const destroy = vi.fn(options.destroy ?? (() => Effect.void));
  const create = vi.fn(options.create ?? ((name: string) => Effect.succeed({ secretId: `${name}-id`, name })));
  const layer = SandboxEnvironmentUpdates.layer.pipe(
    Layer.provide(Layer.mergeAll(
      sandboxes.layer,
      Layer.succeed(E2BSecrets, E2BSecrets.of({ create, destroy })),
      Layer.succeed(DaytonaClient, Effect.die("Daytona is not faked.")),
      Layer.mock(DaytonaSandboxes)({}),
    )),
    Layer.provideMerge(actionContext(options.ctx)),
  );
  return { layer, write, create, destroy, connect: sandboxes.connect };
}

const writtenManifests = (write: ReturnType<typeof setup>["write"]) => write.mock.calls.map(([, data]) => data);

describe("E2B environment updates", () => {
  it.effect("cleans up a late successful secret creation after another creation fails", () => Effect.gen(function* () {
    const late = yield* Deferred.make<{ secretId: string; name: string }>();
    const secondStarted = yield* Deferred.make<void>();
    let calls = 0;
    const { layer, destroy, connect } = setup({
      ctx: environmentCtx(),
      create: () => ++calls === 1
        ? Effect.fail(providerError("provider rejected first secret"))
        : Deferred.succeed(secondStarted, undefined).pipe(Effect.andThen(Deferred.await(late))),
    });

    const imported = yield* SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", "project-1", [
      { envName: "FIRST", value: "first-value" },
      { envName: "SECOND", value: "second-value" },
    ])).pipe(Effect.provide(layer), Effect.exit, Effect.forkChild);
    yield* Deferred.await(secondStarted);
    yield* Effect.yieldNow;
    expect(destroy).not.toHaveBeenCalled();
    yield* Deferred.succeed(late, { secretId: "late-secret", name: "late-name" });

    const exit = yield* Fiber.join(imported);
    assert.isTrue(Exit.isFailure(exit));
    const error = yield* Effect.flip(exit);
    assert.instanceOf(error, ClientError);
    expect(error.code).toBe("SANDBOX_ENV_UPDATE_FAILED");
    expect(error.message).toContain("provider rejected first secret");
    expect(destroy).toHaveBeenCalledWith("late-secret");
    expect(connect).not.toHaveBeenCalled();
  }));

  it.effect("restores the manifest and preserves the secret when the database removal fails", () => Effect.gen(function* () {
    const ctx = environmentCtx({ "projects:removeSandboxEnvironmentVariableInternal": new Error("database unavailable") });
    const { layer, write, destroy } = setup({ ctx });

    const error = yield* SandboxEnvironmentUpdates.use((environment) =>
      environment.remove("author-1", "project-1", "TOKEN")).pipe(Effect.provide(layer), Effect.flip);

    assert.instanceOf(error, ClientError);
    expect(error.code).toBe("SANDBOX_ENV_DELETE_FAILED");
    expect(error.message).toContain("database unavailable");
    expect(destroy).not.toHaveBeenCalled();
    expect(writtenManifests(write)).toEqual(["{}", JSON.stringify({ TOKEN: "old-token" })]);
  }));

  it.effect("keeps a failed provider deletion retryable by restoring the persisted secret reference", () => Effect.gen(function* () {
    const ctx = environmentCtx();
    const { layer, write } = setup({ ctx, destroy: () => Effect.fail(providerError("provider unavailable")) });

    const error = yield* SandboxEnvironmentUpdates.use((environment) =>
      environment.remove("author-1", "project-1", "TOKEN")).pipe(Effect.provide(layer), Effect.flip);

    expect(error.message).toContain("provider unavailable");
    expect(mutationNames(ctx)).toContain("projects:removeSandboxEnvironmentVariableInternal");
    expect(mutationNames(ctx)).toContain("projects:upsertSandboxSecretsInternal");
    expect(mutationNames(ctx).slice(-1)[0]).toBe("projects:releaseSandboxEnvironmentUpdateInternal");
    expect(writtenManifests(write)).toEqual(["{}", "{}", JSON.stringify({ TOKEN: "old-token" }), JSON.stringify({ TOKEN: "old-token" })]);
  }));

  it.effect("points existing thread machines at the new secret before the old one is destroyed", () => Effect.gen(function* () {
    const { layer, write, destroy, connect } = setup({ ctx: environmentCtx() });
    destroy.mockImplementation(() => {
      expect(writtenManifests(write)).toHaveLength(2);
      return Effect.void;
    });

    yield* SandboxEnvironmentUpdates.use((environment) =>
      environment.import("author-1", "project-1", [{ envName: "TOKEN", value: "rotated" }])).pipe(Effect.provide(layer));

    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "e2b", sandboxId: "thread-machine-1" }));
    const manifest = JSON.parse(writtenManifests(write)[1]!) as Record<string, string>;
    expect(manifest.TOKEN).not.toBe("old-token");
    expect(destroy).toHaveBeenCalledWith("old-secret");
  }));

  it.effect("rejects duplicate names before touching the provider", () => Effect.gen(function* () {
    const ctx = environmentCtx();
    const { layer, create } = setup({ ctx });

    const error = yield* SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", "project-1", [
      { envName: "TOKEN", value: "one" },
      { envName: " TOKEN ", value: "two" },
    ])).pipe(Effect.provide(layer), Effect.flip);

    expect(error).toMatchObject({ _tag: "ClientError", code: "DUPLICATE_ENV_NAMES" });
    expect(create).not.toHaveBeenCalled();
    expect(ctx.runMutation).not.toHaveBeenCalled();
  }));
});
