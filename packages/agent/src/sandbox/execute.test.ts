import { assert, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vite-plus/test";

import { fakeSession } from "../test/sandboxes";
import { runSandboxCommand } from "./execute";

const WORK_DIR = "/work/repo";

describe("runSandboxCommand", () => {
  it.effect("passes command, environment and millisecond timeout to the SDK", () => Effect.gen(function* () {
    const run = vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "", output: "ok", timedOut: false }));
    const result = yield* runSandboxCommand(fakeSession({ run } as never, { workDir: WORK_DIR }), "pnpm test", {
      timeoutSeconds: 30,
      env: { CI: "false" },
    });
    expect(result).toMatchObject({ exitCode: 0, output: "ok", timedOut: false });
    expect(run).toHaveBeenCalledWith("export CI='false'; pnpm test", {
      cwd: WORK_DIR, timeoutMs: 30_000, maxOutputBytes: 16 * 1024 * 1024,
    });
  }));

  it.effect("preserves timeout output and maps the SDK's null exit code to 124", () => Effect.gen(function* () {
    const run = vi.fn(async () => ({ exitCode: null, stdout: "partial", stderr: "", output: "partial", timedOut: true }));
    const result = yield* runSandboxCommand(fakeSession({ run } as never, { workDir: WORK_DIR }), "sleep 60", { timeoutSeconds: 1 });
    expect(result).toMatchObject({ exitCode: 124, output: "partial", timedOut: true, timeout: 1 });
  }));

  it.effect("refuses an environment name the shell cannot export", () => Effect.gen(function* () {
    const run = vi.fn();
    const error = yield* Effect.flip(runSandboxCommand(fakeSession({ run } as never), "env", { env: { "BAD-NAME": "x" } }));
    assert.strictEqual(error.reason._tag, "SandboxRefused");
    expect(error.message).toBe("Invalid environment variable name: BAD-NAME");
    expect(run).not.toHaveBeenCalled();
  }));
});
