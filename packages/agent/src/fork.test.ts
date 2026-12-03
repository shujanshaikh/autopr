import { describe, expect, it } from "@effect/vitest";
import { Effect, Semaphore } from "effect";
import { vi } from "vite-plus/test";

import { applyForkChanges, describeChanges, forkWorkspace } from "./fork";
import type { SandboxHandle, SandboxSession, SdkSandboxHandle } from "./sandbox/handle";
import { fakeHandle, fakeSession, sandboxesWithSession } from "./test/sandboxes";

type RunResult = { exitCode: number; stdout: string; stderr: string; output: string };
const exited = (exitCode: number, stdout = "") => ({ exitCode, stdout, stderr: "", output: stdout });

function machines(options: { apply?: RunResult; diff?: string } = {}) {
  const events: string[] = [];
  const patch = new Uint8Array([7, 8, 9]);
  const forkSdk = {
    run: vi.fn(async (command: string) => {
      if (command.includes("git rev-parse HEAD")) {
        events.push("fork:reset");
        return exited(0, "abc123\n");
      }
      events.push("fork:diff");
      return exited(0, options.diff ?? "src/a.ts\nassets/logo.png\n");
    }),
    files: { read: vi.fn(async () => patch) },
  };
  const parentSdk = {
    run: vi.fn(async (command: string) => {
      events.push("parent:apply");
      expect(command).toContain('GIT_INDEX_FILE="$index" git apply --3way');
      return options.apply ?? exited(0);
    }),
    files: { write: vi.fn(async (_path: string, _data: Uint8Array) => void events.push("parent:write")) },
  };
  const fork: SandboxHandle = fakeHandle({
    id: "fork-1",
    attach: Effect.succeed(forkSdk as unknown as SdkSandboxHandle),
  });
  const parent = fakeSession(parentSdk as unknown as Partial<SdkSandboxHandle>, { handle: fakeHandle({ id: "parent-1" }) });
  const deleted: string[] = [];
  const layer = sandboxesWithSession(parent, {
    fork: () => Effect.sync(() => {
      events.push("fork");
      return fork;
    }),
    delete: (sandboxId) => Effect.sync(() => {
      events.push("delete");
      deleted.push(sandboxId);
    }),
  });
  return { events, patch, forkSdk, parentSdk, parent, deleted, layer };
}

const write = (parent: SandboxSession) => Effect.gen(function* () {
  const lock = yield* Semaphore.make(1);
  const { session, head } = yield* forkWorkspace(parent);
  return yield* applyForkChanges(parent, session, head, lock);
});

describe("forked workspaces", () => {
  it.effect("forks a clean workspace and applies its diff to the parent", () => {
    const setup = machines();
    return Effect.gen(function* () {
      const changes = yield* write(setup.parent);

      expect(changes).toEqual({ status: "applied", files: ["src/a.ts", "assets/logo.png"] });
      expect(setup.events).toEqual(["fork", "fork:reset", "fork:diff", "parent:write", "parent:apply"]);
      expect(setup.forkSdk.run.mock.calls[0]![0]).toContain("git reset -q --hard HEAD; git clean -fdq");
      expect(setup.forkSdk.run.mock.calls[1]![0]).toContain("git diff --cached --binary 'abc123' > '/tmp/autopr-sub-agent-fork-1.patch'");
      expect(setup.parentSdk.files.write).toHaveBeenCalledWith("/tmp/autopr-sub-agent-fork-1.patch", setup.patch);
    }).pipe(Effect.provide(setup.layer));
  });

  it.effect("reports a patch that does not apply", () => {
    const setup = machines({ apply: { exitCode: 1, stdout: "", stderr: "", output: "error: patch failed: src/a.ts:3\nU src/a.ts" } });
    return Effect.gen(function* () {
      expect(yield* write(setup.parent)).toEqual({
        status: "conflict",
        files: ["src/a.ts", "assets/logo.png"],
        patch: "/tmp/autopr-sub-agent-fork-1.patch",
        output: "error: patch failed: src/a.ts:3\nU src/a.ts",
      });
    }).pipe(Effect.provide(setup.layer));
  });

  it.effect("skips the parent when the fork changed nothing", () => {
    const setup = machines({ diff: "" });
    return Effect.gen(function* () {
      expect(yield* write(setup.parent)).toEqual({ status: "applied", files: [] });
      expect(setup.parentSdk.run).not.toHaveBeenCalled();
    }).pipe(Effect.provide(setup.layer));
  });

  it("tells the parent what happened to the changes", () => {
    expect(describeChanges({ status: "applied", files: ["a.ts", "b.ts"] })).toBe("Applied the sub-agent's changes to your workspace: a.ts, b.ts.");
    expect(describeChanges({ status: "applied", files: [] })).toBe("The sub-agent made no file changes.");
    expect(describeChanges({ status: "conflict", files: ["a.ts"], patch: "/tmp/x.patch", output: "U a.ts" }))
      .toMatch(/did not apply cleanly to your workspace\. Files: a\.ts\.[\s\S]*patch is at \/tmp\/x\.patch\.[\s\S]*U a\.ts/);
  });
});
