import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

import { SandboxError, SandboxRuntimeNotStartedError } from "@autopr/agent/sandbox";

import { actionContext, fakeActionCtx, fakeHandle, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { SandboxEnvironmentUpdates } from "./sandboxEnvironmentUpdates";

const project = {
  sandboxId: "sandbox-1",
  repoFullName: "owner/repo",
  sandboxEnvironmentVariables: [{ envName: "TOKEN", updatedAt: 0 }],
  threadMachines: [
    { threadId: "thread-1", sandboxId: "thread-machine-1" },
    { threadId: "thread-2", sandboxId: "thread-machine-stopped" },
  ],
};

function environmentCtx(options: { renewed?: boolean } = {}) {
  return fakeActionCtx((name) => {
    if (name.includes("acquireSandboxEnvironmentUpdate")) return project;
    if (name.includes("renewSandboxEnvironmentUpdate")) return options.renewed ?? true;
    if (name.includes("SandboxEnvironmentVariable")) return "VERSION";
    return null;
  });
}

const VALUES = "/home/user/.autopr/env.json";
const SCRIPT = "/home/user/.autopr/env";

function setup(ctx: ReturnType<typeof environmentCtx>, stored: Record<string, Record<string, string>> = { "sandbox-1": { TOKEN: "old" } }) {
  const files = new Map<string, Map<string, string>>();
  const connect = vi.fn(({ sandboxId }: { sandboxId?: string }) => {
    const id = sandboxId!;
    const machine = files.get(id) ?? new Map<string, string>();
    files.set(id, machine);
    if (stored[id]) machine.set(VALUES, JSON.stringify(stored[id]));
    const sdk = {
      files: {
        exists: async (path: string) => machine.has(path),
        read: async (path: string) => machine.get(path) ?? "",
        write: async (written: Record<string, string>, options: { mode: number }) => {
          expect(options.mode).toBe(0o600);
          for (const [path, contents] of Object.entries(written)) machine.set(path, contents);
        },
      },
    };
    return Effect.succeed({ sandbox: fakeHandle({ id }), sdk: sdk as never });
  });
  const inspect = vi.fn((sandboxId: string) => sandboxId === "thread-machine-stopped"
    ? Effect.fail(new SandboxError({ sandboxId, reason: new SandboxRuntimeNotStartedError("archived") }))
    : Effect.flatMap(connect({ sandboxId }), ({ sandbox, sdk }) => Effect.succeed({ ...sandbox, attach: Effect.succeed(sdk) })));
  const sandboxes = fakeSandboxes({ overrides: { connect, inspect } });
  const layer = SandboxEnvironmentUpdates.layer.pipe(
    Layer.provide(sandboxes.layer),
    Layer.provideMerge(actionContext(ctx)),
  );
  const values = (sandboxId: string) => JSON.parse(files.get(sandboxId)?.get(VALUES) ?? "{}") as Record<string, string>;
  const script = (sandboxId: string) => files.get(sandboxId)?.get(SCRIPT);
  return { layer, connect, inspect, values, script };
}

describe("sandbox environment updates", () => {
  it.effect("merges imported values into the project machine and every running thread machine", () => {
    const ctx = environmentCtx();
    const { layer, values, script, connect } = setup(ctx);
    return Effect.gen(function* () {
      const result = yield* SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", "project-1", [
        { envName: "API_URL", value: "https://example.test/?a=1&b='two'" },
      ]));

      expect(result).toEqual({ importedCount: 1 });
      expect(values("sandbox-1")).toEqual({ TOKEN: "old", API_URL: "https://example.test/?a=1&b='two'" });
      expect(values("thread-machine-1")).toEqual(values("sandbox-1"));
      expect(script("sandbox-1")).toBe(`export API_URL='https://example.test/?a=1&b='\\''two'\\'''\nexport TOKEN='old'\n`);
      expect(mutationNames(ctx)).toEqual([
        "projects:acquireSandboxEnvironmentUpdateInternal",
        "projects:renewSandboxEnvironmentUpdateInternal",
        "projects:upsertSandboxEnvironmentVariablesInternal",
        "threads:recordThreadMachineEnvironmentInternal",
        "projects:releaseSandboxEnvironmentUpdateInternal",
      ]);
      expect(ctx.runMutation.mock.calls[3]?.[1]).toEqual({ threadId: "thread-1", sandboxId: "thread-machine-1", version: "VERSION" });
      expect(connect.mock.calls.map(([options]) => options.sandboxId)).not.toContain("thread-machine-stopped");
    }).pipe(Effect.provide(layer));
  });

  it.effect("removes a value everywhere and records the removal", () => {
    const ctx = environmentCtx();
    const { layer, values, script } = setup(ctx, { "sandbox-1": { TOKEN: "old", KEEP: "yes" } });
    return Effect.gen(function* () {
      yield* SandboxEnvironmentUpdates.use((environment) => environment.remove("author-1", "project-1", "TOKEN"));
      expect(values("sandbox-1")).toEqual({ KEEP: "yes" });
      expect(script("thread-machine-1")).toBe("export KEEP='yes'\n");
      expect(mutationNames(ctx)).toContain("projects:removeSandboxEnvironmentVariableInternal");
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes nothing once another update took the lock", () => {
    const ctx = environmentCtx({ renewed: false });
    const { layer, values } = setup(ctx);
    return Effect.gen(function* () {
      const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) =>
        environment.import("author-1", "project-1", [{ envName: "NEW", value: "value" }])));
      expect(error).toMatchObject({ _tag: "ClientError", code: "SANDBOX_ENVIRONMENT_UPDATE_LOCK_LOST" });
      expect(values("sandbox-1")).toEqual({ TOKEN: "old" });
      expect(mutationNames(ctx)).not.toContain("projects:upsertSandboxEnvironmentVariablesInternal");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects duplicate names before touching a machine", () => {
    const ctx = environmentCtx();
    const { layer, connect } = setup(ctx);
    return Effect.gen(function* () {
      const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", "project-1", [
        { envName: "TOKEN", value: "one" },
        { envName: " TOKEN ", value: "two" },
      ])));
      expect(error).toMatchObject({ _tag: "ClientError", code: "DUPLICATE_ENV_NAMES" });
      expect(connect).not.toHaveBeenCalled();
      expect(ctx.runMutation).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("copies the project's values onto a new machine", () => {
    const { layer, values, connect } = setup(environmentCtx());
    return Effect.gen(function* () {
      const target = yield* connect({ sandboxId: "thread-machine-2" });
      yield* SandboxEnvironmentUpdates.use((updates) => updates.copy("sandbox-1", { ...target, workDir: "/home/user" }));
      expect(values("thread-machine-2")).toEqual({ TOKEN: "old" });
    }).pipe(Effect.provide(layer));
  });
});
