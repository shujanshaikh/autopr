import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

import { actionContext, fakeActionCtx, fakeHandle, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { SandboxEnvironmentUpdates } from "./sandboxEnvironmentUpdates";

const project = {
  sandboxId: "sandbox-1",
  repoFullName: "owner/repo",
  sandboxEnvironmentVariables: [{ envName: "TOKEN", updatedAt: 0 }],
};

function environmentCtx(options: { renewed?: boolean; names?: ReadonlyArray<string> } = {}) {
  const known = options.names?.map((envName) => ({ envName, updatedAt: 0 })) ?? project.sandboxEnvironmentVariables;
  return fakeActionCtx((name) => {
    if (name.includes("acquireSandboxEnvironmentUpdate")) return { ...project, sandboxEnvironmentVariables: known };
    if (name.includes("renewSandboxEnvironmentUpdate")) return options.renewed ?? true;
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
      run: async (command: string, options: { cwd?: string }) => {
        expect(options.cwd).toBe("/home/user");
        for (const [, from, to] of command.matchAll(/mv -f '([^']+)' '([^']+)'/g)) {
          machine.set(to!, machine.get(from!)!);
          machine.delete(from!);
        }
        return { exitCode: 0, stdout: "", stderr: "", output: "", timedOut: false };
      },
    };
    return Effect.succeed({ sandbox: fakeHandle({ id }), sdk: sdk as never });
  });
  const sandboxes = fakeSandboxes({ overrides: { connect } });
  const layer = SandboxEnvironmentUpdates.layer.pipe(
    Layer.provide(sandboxes.layer),
    Layer.provideMerge(actionContext(ctx)),
  );
  const values = (sandboxId: string) => JSON.parse(files.get(sandboxId)?.get(VALUES) ?? "{}") as Record<string, string>;
  const script = (sandboxId: string) => files.get(sandboxId)?.get(SCRIPT);
  return { layer, connect, values, script, files };
}

describe("sandbox environment updates", () => {
  it.effect("merges imported values into the project machine only", () => {
    const ctx = environmentCtx();
    const { layer, values, script, connect } = setup(ctx);
    return Effect.gen(function* () {
      const result = yield* SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", "project-1", [
        { envName: "API_URL", value: "https://example.test/?a=1&b='two'" },
      ]));

      expect(result).toEqual({ importedCount: 1 });
      expect(values("sandbox-1")).toEqual({ TOKEN: "old", API_URL: "https://example.test/?a=1&b='two'" });
      expect(script("sandbox-1")).toBe(`AUTOPR_ENV_REVISION=0\nAUTOPR_ENV_NAMES='API_URL TOKEN'\nexport API_URL='https://example.test/?a=1&b='\\''two'\\'''\nexport TOKEN='old'\n`);
      expect(mutationNames(ctx)).toEqual([
        "projects:acquireSandboxEnvironmentUpdateInternal",
        "projects:renewSandboxEnvironmentUpdateInternal",
        "projects:upsertSandboxEnvironmentVariablesInternal",
        "projects:releaseSandboxEnvironmentUpdateInternal",
      ]);
      expect(connect.mock.calls.map(([options]) => options.sandboxId)).toEqual(["sandbox-1"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("removes a value and records the removal", () => {
    const ctx = environmentCtx({ names: ["TOKEN", "KEEP"] });
    const { layer, values, script } = setup(ctx, { "sandbox-1": { TOKEN: "old", KEEP: "yes" } });
    return Effect.gen(function* () {
      yield* SandboxEnvironmentUpdates.use((environment) => environment.remove("author-1", "project-1", "TOKEN"));
      expect(values("sandbox-1")).toEqual({ KEEP: "yes" });
      expect(script("sandbox-1")).toBe("AUTOPR_ENV_REVISION=0\nAUTOPR_ENV_NAMES='KEEP'\nexport KEEP='yes'\n");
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

  it.effect("refuses names the sandbox's own commands rely on", () => {
    const ctx = environmentCtx();
    const { layer, connect } = setup(ctx);
    return Effect.gen(function* () {
      for (const envName of ["PATH", "HOME", "LD_PRELOAD", "AUTOPR_ENV_REVISION", "ASCII_TOKEN", "BOX_ID", "LD_TRACE_LOADED_OBJECTS", "GLIBC_TUNABLES"]) {
        const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) =>
          environment.import("author-1", "project-1", [{ envName, value: "x" }])));
        expect(error).toMatchObject({ _tag: "ClientError", code: "RESERVED_ENV_NAME" });
      }
      expect(connect).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("measures values in bytes, so multibyte text cannot exceed the kernel's per-variable limit", () => {
    const ctx = environmentCtx();
    const { layer, connect } = setup(ctx);
    return Effect.gen(function* () {
      const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) =>
        environment.import("author-1", "project-1", [{ envName: "WIDE", value: "é".repeat(40_000) }])));
      expect(error).toMatchObject({ _tag: "ClientError", code: "INVALID_ENV_VALUE" });
      expect(connect).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses an import larger than 256 KiB before taking the lock", () => {
    const ctx = environmentCtx();
    const { layer, connect } = setup(ctx);
    return Effect.gen(function* () {
      const entries = Array.from({ length: 5 }, (_, index) => ({ envName: `BIG_${index}`, value: "x".repeat(60 * 1024) }));
      const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", "project-1", entries)));
      expect(error).toMatchObject({ _tag: "ClientError", code: "SANDBOX_ENVIRONMENT_TOO_LARGE" });
      expect(connect).not.toHaveBeenCalled();
      expect(ctx.runMutation).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses an import that fits alone but would grow the stored environment past 256 KiB", () => {
    const ctx = environmentCtx({ names: ["STORED"] });
    const { layer, values } = setup(ctx, { "sandbox-1": { STORED: "x".repeat(200 * 1024) } });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) =>
        environment.import("author-1", "project-1", [{ envName: "MORE", value: "y".repeat(60 * 1024) }])));
      expect(error).toMatchObject({ _tag: "ClientError", code: "SANDBOX_ENVIRONMENT_TOO_LARGE" });
      expect(Object.keys(values("sandbox-1"))).toEqual(["STORED"]);
      expect(mutationNames(ctx)).toContain("projects:acquireSandboxEnvironmentUpdateInternal");
      expect(mutationNames(ctx)).not.toContain("projects:upsertSandboxEnvironmentVariablesInternal");
    }).pipe(Effect.provide(layer));
  });

  it.effect("drops values Convex does not know, so a half-finished update never spreads a hidden value", () => {
    const ctx = environmentCtx();
    const { layer, values } = setup(ctx, { "sandbox-1": { TOKEN: "old", ORPHAN: "hidden" } });
    return Effect.gen(function* () {
      yield* SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", "project-1", [{ envName: "NEW", value: "v" }]));
      expect(values("sandbox-1")).toEqual({ TOKEN: "old", NEW: "v" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("still removes a variable from an environment that is already over the limit", () => {
    const ctx = environmentCtx({ names: ["HUGE", "KEEP"] });
    const { layer, values } = setup(ctx, { "sandbox-1": { HUGE: "x".repeat(300 * 1024), KEEP: "yes" } });
    return Effect.gen(function* () {
      yield* SandboxEnvironmentUpdates.use((environment) => environment.remove("author-1", "project-1", "HUGE"));
      expect(values("sandbox-1")).toEqual({ KEEP: "yes" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("installs the project's values on a machine together with their version, by rename", () => {
    const { layer, values, script, connect, files } = setup(environmentCtx());
    return Effect.gen(function* () {
      const target = { ...(yield* connect({ sandboxId: "thread-machine-2" })), workDir: "/home/user" };
      yield* SandboxEnvironmentUpdates.use((updates) => updates.sync("sandbox-1", target, 3, ["TOKEN"]));
      expect(values("thread-machine-2")).toEqual({ TOKEN: "old" });
      expect(script("thread-machine-2")).toBe("AUTOPR_ENV_REVISION=3\nAUTOPR_ENV_NAMES='TOKEN'\nexport TOKEN='old'\n");
      expect([...files.get("thread-machine-2")!.keys()].sort()).toEqual([SCRIPT, VALUES]);

      connect.mockClear();
      yield* SandboxEnvironmentUpdates.use((updates) => updates.sync("sandbox-1", target, 3, ["TOKEN"]));
      expect(connect).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });
});
