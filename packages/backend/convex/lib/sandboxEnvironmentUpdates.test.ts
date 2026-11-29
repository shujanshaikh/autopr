import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { getFunctionName } from "convex/server";
import { Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

import { actionContext, fakeActionCtx, fakeHandle, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { decryptEnvironment, encryptEnvironment } from "./environmentCipher";
import { SandboxEnvironmentUpdates } from "./sandboxEnvironmentUpdates";

const VALUES = "/home/user/.autopr/env.json";
const SCRIPT = "/home/user/.autopr/env";

type Variable = { envName: string; updatedAt: number };
type Store = { revision: number; variables: Array<Variable>; ciphertext?: string; legacySandboxId?: string };

const known = (...names: Array<string>) => names.map((envName) => ({ envName, updatedAt: 0 }));

function storeCtx(store: Store, options: { racing?: boolean; beforeMigration?: () => void; thread?: Store } = {}) {
  return fakeActionCtx((name, args) => {
    const thread = options.thread;
    if (name === "projects:getThreadEnvironmentInternal" && thread) {
      return { revision: thread.revision, variables: thread.variables, ciphertext: thread.ciphertext };
    }
    if (name === "projects:writeThreadEnvironmentInternal" && thread) {
      if (args.expectedRevision !== thread.revision) return false;
      thread.ciphertext = args.ciphertext as string;
      thread.variables = args.variables as Array<Variable>;
      thread.revision += 1;
      return true;
    }
    const project = () => ({
      revision: store.revision,
      variables: store.variables,
      ciphertext: store.ciphertext,
      legacySandboxId: !store.ciphertext && store.variables.length > 0 ? store.legacySandboxId : undefined,
    });
    if (name === "projects:getSandboxEnvironmentInternal") return project();
    if (name === "projects:getMachineEnvironmentInternal") {
      return {
        project: project(),
        thread: args.threadId && thread ? { revision: thread.revision, variables: thread.variables, ciphertext: thread.ciphertext } : undefined,
      };
    }
    if (name === "projects:writeSandboxEnvironmentInternal") {
      if (options.racing) store.revision += 1;
      if (!args.bumpRevision) options.beforeMigration?.();
      if (args.expectedRevision !== store.revision) return false;
      if (store.ciphertext && !args.bumpRevision) return false;
      store.ciphertext = args.ciphertext as string;
      if (args.bumpRevision) {
        store.variables = args.variables as Array<Variable>;
        store.revision += 1;
      }
      return true;
    }
    return null;
  });
}

function setup(ctx: ReturnType<typeof storeCtx>, machines: Record<string, Record<string, string>> = {}) {
  const files = new Map<string, Map<string, string>>();
  const writes = vi.fn();
  const machine = (id: string) => {
    const existing = files.get(id);
    if (existing) return existing;
    const created = new Map<string, string>();
    if (machines[id]) created.set(VALUES, JSON.stringify(machines[id]));
    files.set(id, created);
    return created;
  };
  const connect = vi.fn(({ sandboxId }: { sandboxId?: string }) => {
    const id = sandboxId!;
    const disk = machine(id);
    const sdk = {
      files: {
        exists: async (path: string) => disk.has(path),
        read: async (path: string) => disk.get(path) ?? "",
        write: async (written: Record<string, string>, options: { mode: number }) => {
          writes(id);
          expect(options.mode).toBe(0o600);
          for (const [path, contents] of Object.entries(written)) disk.set(path, contents);
        },
      },
      run: async (command: string, options: { cwd?: string }) => {
        expect(options.cwd).toBe("/home/user");
        for (const [, from, to] of command.matchAll(/mv -f '([^']+)' '([^']+)'/g)) {
          disk.set(to!, disk.get(from!)!);
          disk.delete(from!);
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
  const session = (sandboxId: string) => connect({ sandboxId }).pipe(Effect.map((session) => ({ ...session, workDir: "/home/user" })));
  const values = (sandboxId: string) => JSON.parse(files.get(sandboxId)?.get(VALUES) ?? "{}") as Record<string, string>;
  const script = (sandboxId: string) => files.get(sandboxId)?.get(SCRIPT);
  return { layer, connect, writes, session, values, script, files };
}

const sealed = (values: Record<string, string>) => Effect.runSync(encryptEnvironment(values));
const opened = (store: Store) => Effect.runSync(decryptEnvironment(store.ciphertext!));

describe("sandbox environment updates", () => {
  beforeEach(() => {
    vi.stubEnv("AUTOPR_ENV_SECRET", "test-secret");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("encrypts imported values into Convex and bumps the revision with the new names", () => {
    const store: Store = { revision: 4, variables: known("TOKEN"), ciphertext: sealed({ TOKEN: "old" }) };
    const ctx = storeCtx(store);
    const { layer, connect } = setup(ctx);
    return Effect.gen(function* () {
      const result = yield* SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", { projectId: "project-1" }, [
        { envName: " API_URL ", value: "https://example.test/?a=1&b='two'" },
      ]));

      expect(result).toEqual({ importedCount: 1 });
      expect(store.ciphertext).not.toContain("example.test");
      expect(opened(store)).toEqual({ TOKEN: "old", API_URL: "https://example.test/?a=1&b='two'" });
      expect(store.variables.map((variable) => variable.envName)).toEqual(["API_URL", "TOKEN"]);
      expect(store.revision).toBe(5);
      expect(mutationNames(ctx)).toEqual(["projects:writeSandboxEnvironmentInternal"]);
      expect(ctx.runMutation.mock.calls[0]![1]).toMatchObject({ expectedRevision: 4, bumpRevision: true });
      expect(connect).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("removes a value and its name", () => {
    const store: Store = { revision: 1, variables: known("KEEP", "TOKEN"), ciphertext: sealed({ TOKEN: "old", KEEP: "yes" }) };
    const { layer } = setup(storeCtx(store));
    return Effect.gen(function* () {
      expect(yield* SandboxEnvironmentUpdates.use((environment) => environment.remove("author-1", { projectId: "project-1" }, "TOKEN"))).toBeNull();
      expect(opened(store)).toEqual({ KEEP: "yes" });
      expect(store.variables).toEqual(known("KEEP"));
      expect(store.revision).toBe(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails without writing when another update changed the revision first", () => {
    const ciphertext = sealed({ TOKEN: "old" });
    const store: Store = { revision: 1, variables: known("TOKEN"), ciphertext };
    const { layer } = setup(storeCtx(store, { racing: true }));
    return Effect.gen(function* () {
      const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) =>
        environment.import("author-1", { projectId: "project-1" }, [{ envName: "NEW", value: "value" }])));
      expect(error).toMatchObject({ _tag: "ClientError", code: "SANDBOX_ENVIRONMENT_UPDATE_IN_PROGRESS" });
      expect(store.ciphertext).toBe(ciphertext);
      expect(store.variables).toEqual(known("TOKEN"));
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects duplicate names before reading or writing Convex", () => {
    const ctx = storeCtx({ revision: 0, variables: [] });
    const { layer } = setup(ctx);
    return Effect.gen(function* () {
      const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", { projectId: "project-1" }, [
        { envName: "TOKEN", value: "one" },
        { envName: " TOKEN ", value: "two" },
      ])));
      expect(error).toMatchObject({ _tag: "ClientError", code: "DUPLICATE_ENV_NAMES" });
      expect(ctx.runQuery).not.toHaveBeenCalled();
      expect(ctx.runMutation).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses names the sandbox's own commands rely on", () => {
    const ctx = storeCtx({ revision: 0, variables: [] });
    const { layer } = setup(ctx);
    return Effect.gen(function* () {
      for (const envName of ["PATH", "HOME", "LD_PRELOAD", "AUTOPR_ENV_REVISION", "ASCII_TOKEN", "BOX_ID", "LD_TRACE_LOADED_OBJECTS", "GLIBC_TUNABLES"]) {
        const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) =>
          environment.import("author-1", { projectId: "project-1" }, [{ envName, value: "x" }])));
        expect(error).toMatchObject({ _tag: "ClientError", code: "RESERVED_ENV_NAME" });
      }
      expect(ctx.runMutation).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("measures values in bytes, so multibyte text cannot exceed the kernel's per-variable limit", () => {
    const ctx = storeCtx({ revision: 0, variables: [] });
    const { layer } = setup(ctx);
    return Effect.gen(function* () {
      const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) =>
        environment.import("author-1", { projectId: "project-1" }, [{ envName: "WIDE", value: "é".repeat(40_000) }])));
      expect(error).toMatchObject({ _tag: "ClientError", code: "INVALID_ENV_VALUE" });
      expect(ctx.runMutation).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses an import larger than 256 KiB before reading Convex", () => {
    const ctx = storeCtx({ revision: 0, variables: [] });
    const { layer } = setup(ctx);
    return Effect.gen(function* () {
      const entries = Array.from({ length: 5 }, (_, index) => ({ envName: `BIG_${index}`, value: "x".repeat(60 * 1024) }));
      const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", { projectId: "project-1" }, entries)));
      expect(error).toMatchObject({ _tag: "ClientError", code: "SANDBOX_ENVIRONMENT_TOO_LARGE" });
      expect(ctx.runQuery).not.toHaveBeenCalled();
      expect(ctx.runMutation).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses an import that fits alone but would grow the stored environment past 256 KiB", () => {
    const ciphertext = sealed({ STORED: "x".repeat(200 * 1024) });
    const store: Store = { revision: 0, variables: known("STORED"), ciphertext };
    const ctx = storeCtx(store);
    const { layer } = setup(ctx);
    return Effect.gen(function* () {
      const error = yield* Effect.flip(SandboxEnvironmentUpdates.use((environment) =>
        environment.import("author-1", { projectId: "project-1" }, [{ envName: "MORE", value: "y".repeat(60 * 1024) }])));
      expect(error).toMatchObject({ _tag: "ClientError", code: "SANDBOX_ENVIRONMENT_TOO_LARGE" });
      expect(store.ciphertext).toBe(ciphertext);
      expect(ctx.runMutation).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("still removes a variable from an environment that is already over the limit", () => {
    const store: Store = { revision: 0, variables: known("HUGE", "KEEP"), ciphertext: sealed({ HUGE: "x".repeat(300 * 1024), KEEP: "yes" }) };
    const { layer } = setup(storeCtx(store));
    return Effect.gen(function* () {
      yield* SandboxEnvironmentUpdates.use((environment) => environment.remove("author-1", { projectId: "project-1" }, "HUGE"));
      expect(opened(store)).toEqual({ KEEP: "yes" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("drops stored values Convex has no name for, so a half-finished update never spreads a hidden value", () => {
    const store: Store = { revision: 0, variables: known("TOKEN"), ciphertext: sealed({ TOKEN: "old", ORPHAN: "hidden" }) };
    const { layer } = setup(storeCtx(store));
    return Effect.gen(function* () {
      yield* SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", { projectId: "project-1" }, [{ envName: "NEW", value: "v" }]));
      expect(opened(store)).toEqual({ TOKEN: "old", NEW: "v" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("installs the stored values on a machine with their revision, and skips a machine already at that revision", () => {
    const store: Store = { revision: 3, variables: known("TOKEN"), ciphertext: sealed({ TOKEN: "old" }) };
    const ctx = storeCtx(store);
    const { layer, session, values, script, files, writes } = setup(ctx);
    return Effect.gen(function* () {
      const target = yield* session("thread-machine-2");
      yield* SandboxEnvironmentUpdates.use((updates) => updates.sync("author-1", { projectId: "project-1" }, target));
      expect(values("thread-machine-2")).toEqual({ TOKEN: "old" });
      expect(script("thread-machine-2")).toBe("AUTOPR_ENV_REVISION=3\nAUTOPR_ENV_NAMES='TOKEN'\nexport TOKEN='old'\n");
      expect([...files.get("thread-machine-2")!.keys()].sort()).toEqual([SCRIPT, VALUES]);
      expect(writes).toHaveBeenCalledTimes(1);

      yield* SandboxEnvironmentUpdates.use((updates) => updates.sync("author-1", { projectId: "project-1" }, target));
      expect(writes).toHaveBeenCalledTimes(1);
      expect(ctx.runMutation).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("migrates a legacy project VM's values into Convex once", () => {
    const store: Store = { revision: 2, variables: known("TOKEN"), legacySandboxId: "project-vm" };
    const ctx = storeCtx(store);
    const { layer, session, values, connect } = setup(ctx, { "project-vm": { TOKEN: "old", ORPHAN: "hidden" } });
    return Effect.gen(function* () {
      const target = yield* session("thread-machine-2");
      yield* SandboxEnvironmentUpdates.use((updates) => updates.sync("author-1", { projectId: "project-1" }, target));
      expect(values("thread-machine-2")).toEqual({ TOKEN: "old" });
      expect(opened(store)).toEqual({ TOKEN: "old" });
      expect(store.revision).toBe(2);
      expect(ctx.runMutation.mock.calls[0]![1]).toMatchObject({ expectedRevision: 2, bumpRevision: false });

      connect.mockClear();
      yield* SandboxEnvironmentUpdates.use((environment) => environment.import("author-1", { projectId: "project-1" }, [{ envName: "NEW", value: "v" }]));
      expect(connect).not.toHaveBeenCalled();
      expect(opened(store)).toEqual({ TOKEN: "old", NEW: "v" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("installs the newer values, not the old VM's, when an update lands while migrating", () => {
    const store: Store = { revision: 2, variables: known("TOKEN"), legacySandboxId: "project-vm" };
    const ctx = storeCtx(store, {
      beforeMigration: () => {
        if (store.ciphertext) return;
        store.ciphertext = sealed({ TOKEN: "new" });
        store.revision = 3;
      },
    });
    const { layer, session, values } = setup(ctx, { "project-vm": { TOKEN: "old" } });
    return Effect.gen(function* () {
      const target = yield* session("thread-machine-3");
      yield* SandboxEnvironmentUpdates.use((updates) => updates.sync("author-1", { projectId: "project-1" }, target));
      expect(values("thread-machine-3")).toEqual({ TOKEN: "new" });
      expect(opened(store)).toEqual({ TOKEN: "new" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes thread variables to the thread, never the project", () => {
    const store: Store = { revision: 4, variables: known("TOKEN"), ciphertext: sealed({ TOKEN: "project" }) };
    const thread: Store = { revision: 0, variables: [] };
    const ctx = storeCtx(store, { thread });
    const { layer } = setup(ctx);
    return Effect.gen(function* () {
      yield* SandboxEnvironmentUpdates.use((environment) =>
        environment.import("author-1", { projectId: "project-1", threadId: "thread-1" }, [{ envName: "TOKEN", value: "thread" }]));
      expect(opened(thread)).toEqual({ TOKEN: "thread" });
      expect(thread.variables.map((variable) => variable.envName)).toEqual(["TOKEN"]);
      expect(opened(store)).toEqual({ TOKEN: "project" });
      expect(store.revision).toBe(4);
      expect(mutationNames(ctx)).toEqual(["projects:writeThreadEnvironmentInternal"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("installs project and thread values together, thread values winning, at their summed revision", () => {
    const store: Store = { revision: 3, variables: known("TOKEN", "SHARED"), ciphertext: sealed({ TOKEN: "project", SHARED: "s" }) };
    const thread: Store = { revision: 5, variables: known("TOKEN"), ciphertext: sealed({ TOKEN: "thread" }) };
    const ctx = storeCtx(store, { thread });
    const { layer, session, values, script, writes } = setup(ctx);
    return Effect.gen(function* () {
      const target = yield* session("thread-machine-4");
      const scope = { projectId: "project-1", threadId: "thread-1" };
      yield* SandboxEnvironmentUpdates.use((updates) => updates.sync("author-1", scope, target));
      expect(values("thread-machine-4")).toEqual({ TOKEN: "thread", SHARED: "s" });
      expect(script("thread-machine-4")).toMatch(/^AUTOPR_ENV_REVISION=8\n/);
      expect(ctx.runQuery.mock.calls.map(([ref]) => getFunctionName(ref as never))).toEqual(["projects:getMachineEnvironmentInternal"]);

      yield* SandboxEnvironmentUpdates.use((updates) => updates.sync("author-1", scope, target));
      expect(writes).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reveals one stored project value, and refuses a name it does not hold", () => {
    const store: Store = { revision: 2, variables: known("TOKEN"), ciphertext: sealed({ TOKEN: "secret" }) };
    const { layer } = setup(storeCtx(store));
    return Effect.gen(function* () {
      expect(yield* SandboxEnvironmentUpdates.use((environment) => environment.reveal("author-1", "project-1", "TOKEN"))).toBe("secret");
      const missing = yield* SandboxEnvironmentUpdates.use((environment) => environment.reveal("author-1", "project-1", "NOPE")).pipe(Effect.flip);
      expect(missing).toMatchObject({ code: "ENV_VARIABLE_NOT_FOUND" });
    }).pipe(Effect.provide(layer));
  });
});
