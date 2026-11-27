import { assert, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vite-plus/test";

import { makeAgentRun } from "./agent-run";
import { fakeHandle, fakeSession, sandboxesWithSession } from "./test/sandboxes";

const WORK_DIR = "/home/daytona/repo";

/** A session whose `run` serves the instruction-file reads from `files`. */
function sessionWith(files: Record<string, string>, run?: () => Promise<unknown>) {
  const sdk = {
    run: vi.fn(run ?? (async (command: string) => {
      const path = /wc -c < '(.*?)'/.exec(command)?.[1] ?? "";
      const cap = Number(/head -c (\d+)/.exec(command)?.[1]);
      const text = files[path];
      if (text === undefined) return { exitCode: 43, stdout: "", stderr: "", output: "", timedOut: false };
      const bytes = Buffer.from(text);
      return { exitCode: 0, stdout: `${bytes.length}\n${bytes.subarray(0, cap).toString("base64")}`, stderr: "", output: "", timedOut: false };
    })),
  };
  return sandboxesWithSession(fakeSession(sdk as never, {
    workDir: WORK_DIR,
    handle: fakeHandle({ id: "sandbox-1", name: "autopr-test", snapshot: "autopr-cua" }),
  }));
}

const tools = ["run", "read_file"];
const prompt = {
  modelId: "gpt-5.5",
  modelProviderName: "ChatGPT / Codex subscription",
  appendSystemPrompt: "Stable policy.",
  runContext: "Thread ID: thread-1",
};

describe("makeAgentRun", () => {
  it.effect("puts project instructions and per-run facts in the setup context, not the system prompt", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ provider: "daytona", cacheKey: "thread-1", workDir: WORK_DIR }, tools, prompt);

    assert.deepStrictEqual(run.sandbox, { cacheKey: "thread-1", provider: "daytona", sandboxId: "sandbox-1", workDir: WORK_DIR });
    expect(run.setupContext).toContain("Use pnpm.");
    expect(run.setupContext).toContain('path="AGENTS.md"');
    expect(run.setupContext).toContain("Sandbox ID: sandbox-1");
    expect(run.setupContext).toContain("Thread ID: thread-1");
    expect(run.instructions).not.toMatch(/sandbox-1|thread-1|Use pnpm/);
    expect(run.instructions).toContain("- read_file: ");
  }).pipe(Effect.provide(sessionWith({ [`${WORK_DIR}/AGENTS.md`]: "Use pnpm." }))));

  it.effect("prefers AGENTS.override.md and marks a file cut at the byte limit", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ provider: "daytona", workDir: WORK_DIR }, tools, prompt);

    expect(run.setupContext).toContain('path="AGENTS.override.md"');
    expect(run.setupContext).not.toContain("Base.");
    expect(run.setupContext).toContain("[Instruction file truncated by harness byte limit.]");
  }).pipe(Effect.provide(sessionWith({
    [`${WORK_DIR}/AGENTS.override.md`]: `Override.${"x".repeat(40_000)}`,
    [`${WORK_DIR}/AGENTS.md`]: "Base.",
  }))));

  it.effect("runs without project context when the repository has no instructions", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ provider: "daytona", workDir: WORK_DIR }, tools, prompt);
    expect(run.setupContext).not.toContain("<project_context");
  }).pipe(Effect.provide(sessionWith({}))));

  it.effect("fails instead of dropping instructions it could not read", () => Effect.gen(function* () {
    const error = yield* Effect.flip(makeAgentRun({ provider: "daytona", workDir: WORK_DIR }, tools, prompt));
    assert.strictEqual(error._tag, "ProjectInstructionsError");
    expect(error.message).toContain("sandbox unavailable");
  }).pipe(Effect.provide(sessionWith({}, async () => ({
    exitCode: 1, stdout: "", stderr: "sandbox unavailable", output: "", timedOut: false,
  })))));
});
