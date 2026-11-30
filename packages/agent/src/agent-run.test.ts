import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Scope } from "effect";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vite-plus/test";

import { makeAgentRun } from "./agent-run";
import { SandboxError, SandboxRefused } from "./sandbox/errors";
import { advance, fakeHandle, fakeSession, sandboxesWithSession } from "./test/sandboxes";

const WORK_DIR = "/home/user/repo";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function sessionWith(
  files: Record<string, string>,
  run?: () => Promise<unknown>,
  prepare?: (root: string) => void,
  keepAlive?: ReturnType<typeof fakeHandle>["keepAlive"],
) {
  const root = mkdtempSync(join(tmpdir(), "autopr-agent-run-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  mkdirSync(join(root, WORK_DIR), { recursive: true });
  prepare?.(root);
  const sdk = {
    run: vi.fn(run ?? (async (command: string, options?: { cwd?: string }) => {
      const cwd = join(root, options?.cwd ?? "/");
      const result = spawnSync("bash", ["-c", command.replaceAll(WORK_DIR, join(root, WORK_DIR))], { cwd, encoding: "utf8", timeout: 5_000 });
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: "", timedOut: false };
    })),
    files: {
      write: vi.fn(async (path: string, data: string | Uint8Array) => {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), data);
      }),
      read: vi.fn(async (path: string) => new Uint8Array(readFileSync(join(root, path)))),
    },
  };
  return {
    sdk,
    layer: sandboxesWithSession(fakeSession(sdk as never, {
      workDir: WORK_DIR,
      handle: fakeHandle({ id: "sandbox-1", name: "autopr-test", keepAlive }),
    })),
  };
}

const gitInit = (root: string) => {
  spawnSync("git", ["init", "-q"], { cwd: join(root, WORK_DIR) });
};

const tools = ["run", "read_file"];
const prompt = {
  modelId: "gpt-5.5",
  modelProviderName: "ChatGPT / Codex subscription",
  appendSystemPrompt: "Stable policy.",
  runContext: "Thread ID: thread-1",
};

describe("makeAgentRun", () => {
  const withAgents = sessionWith({ [`${WORK_DIR}/AGENTS.md`]: "Use pnpm." });
  it.effect("puts project instructions and per-run facts in the setup context, not the system prompt", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ cacheKey: "thread-1", workDir: WORK_DIR }, tools, prompt);

    assert.deepStrictEqual(run.sandbox, { cacheKey: "thread-1", sandboxId: "sandbox-1", workDir: WORK_DIR });
    expect(run.setupContext).toContain("Use pnpm.");
    expect(run.setupContext).toContain('path="AGENTS.md"');
    expect(run.setupContext).toContain("Sandbox ID: sandbox-1");
    expect(run.setupContext).toContain("Thread ID: thread-1");
    expect(run.instructions).not.toMatch(/sandbox-1|thread-1|Use pnpm/);
    expect(run.instructions).toContain("- read_file: ");
    expect(withAgents.sdk.run).toHaveBeenCalledTimes(3);
  }).pipe(Effect.provide(withAgents.layer)));

  it.effect("prefers AGENTS.override.md and marks a file cut at the byte limit", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt);

    expect(run.setupContext).toContain('path="AGENTS.override.md"');
    expect(run.setupContext).not.toContain("Base.");
    expect(run.setupContext).toContain("[Instruction file truncated by harness byte limit.]");
  }).pipe(Effect.provide(sessionWith({
    [`${WORK_DIR}/AGENTS.override.md`]: `Override.${"x".repeat(40_000)}`,
    [`${WORK_DIR}/AGENTS.md`]: "Base.",
  }).layer)));

  it.effect("falls back to AGENTS.md when the override is blank", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt);

    expect(run.setupContext).toContain('path="AGENTS.md"');
    expect(run.setupContext).toContain("Base.");
  }).pipe(Effect.provide(sessionWith({
    [`${WORK_DIR}/AGENTS.override.md`]: " \n",
    [`${WORK_DIR}/AGENTS.md`]: "Base.",
  }).layer)));

  it.effect("runs without project context when the repository has no instructions", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt);
    expect(run.setupContext).not.toContain("<project_context");
    expect(run.setupContext).not.toContain("<workspace_setup");
  }).pipe(Effect.provide(sessionWith({}).layer)));

  it.effect("fails when an instruction path cannot be read", () => Effect.gen(function* () {
    const error = yield* Effect.flip(makeAgentRun({ workDir: WORK_DIR }, tools, prompt));
    assert.strictEqual(error._tag, "ProjectInstructionsError");
  }).pipe(Effect.provide(sessionWith({ [`${WORK_DIR}/AGENTS.override.md/nested`]: "dir" }).layer)));

  it.effect("ignores an unreadable AGENTS.md when the override is usable", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt);
    expect(run.setupContext).toContain('path="AGENTS.override.md"');
  }).pipe(Effect.provide(sessionWith({
    [`${WORK_DIR}/AGENTS.override.md`]: "Override.",
    [`${WORK_DIR}/AGENTS.md/nested`]: "dir",
  }).layer)));

  it.effect("does not open a fallback that is not a regular file", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt);
    expect(run.setupContext).toContain('path="AGENTS.override.md"');
  }).pipe(Effect.provide(sessionWith({ [`${WORK_DIR}/AGENTS.override.md`]: "Override." }, undefined, (root) => {
    spawnSync("mkfifo", [join(root, WORK_DIR, "AGENTS.md")]);
  }).layer)), 10_000);

  it.effect("tells the agent the workspace setup already ran", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt);
    expect(run.setupContext).toContain('<workspace_setup status="ready">');
    expect(run.setupContext).toContain("Do not reinstall dependencies");
  }).pipe(Effect.provide(sessionWith({ [`${WORK_DIR}/.autopr/setup.sh`]: "true\n" }, undefined, gitInit).layer)));

  it.effect("shows the agent why the workspace setup failed", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt);
    expect(run.setupContext).toContain('<workspace_setup status="failed">');
    expect(run.setupContext).toMatch(/exit code 1\. Full log: \S+\/\.git\/autopr-setup\.log\./);
    expect(run.setupContext).toContain("ERR_PNPM_OUTDATED_LOCKFILE &lt;x&gt;");
  }).pipe(Effect.provide(sessionWith({
    [`${WORK_DIR}/.autopr/setup.sh`]: "echo 'ERR_PNPM_OUTDATED_LOCKFILE <x>' >&2\nexit 1\n",
  }, undefined, gitInit).layer)));

  it.effect("fails instead of dropping instructions it could not read", () => Effect.gen(function* () {
    const error = yield* Effect.flip(makeAgentRun({ workDir: WORK_DIR }, tools, prompt));
    assert.strictEqual(error._tag, "ProjectInstructionsError");
    expect(error.message).toContain("sandbox unavailable");
  }).pipe(Effect.provide(sessionWith({}, async () => ({
    exitCode: 1, stdout: "", stderr: "sandbox unavailable", output: "", timedOut: false,
  })).layer)));

  it.effect("keeps the sandbox awake for the whole turn, through a failed ping, and stops when the turn ends", () => {
    let pings = 0;
    const keepAlive = Effect.suspend(() => {
      pings += 1;
      return pings === 1 ? Effect.fail(new SandboxError({ reason: new SandboxRefused({ message: "busy" }) })) : Effect.void;
    });
    return Effect.gen(function* () {
      const turn = yield* Scope.make();
      yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt).pipe(Scope.provide(turn));
      yield* advance(5 * 60_000, 30_000);
      expect(pings).toBe(11);

      yield* Scope.close(turn, Exit.void);
      yield* advance(5 * 60_000, 30_000);
      expect(pings).toBe(11);
    }).pipe(Effect.provide(sessionWith({}, undefined, undefined, keepAlive).layer));
  });

  it.effect("does not let a stalled ping hold the next one past the idle window", () => {
    let pings = 0;
    const keepAlive = Effect.suspend(() => {
      pings += 1;
      return pings === 1 ? Effect.never : Effect.void;
    });
    return Effect.gen(function* () {
      yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt);
      yield* advance(60_000, 5_000);
      expect(pings).toBe(2);
    }).pipe(Effect.provide(sessionWith({}, undefined, undefined, keepAlive).layer));
  });

  it.effect("reports the sandbox ready before workspace setup runs, even when setup then fails", () => {
    const order: string[] = [];
    const { sdk, layer } = sessionWith({ [`${WORK_DIR}/.autopr/setup.sh`]: "exit 1\n" }, undefined, gitInit);
    const run = sdk.run.getMockImplementation()!;
    sdk.run.mockImplementation((async (command: string, options?: { cwd?: string }) => {
      if (command.includes("autopr-setup")) order.push("setup");
      return await (run as (command: string, options?: { cwd?: string }) => Promise<unknown>)(command, options);
    }) as never);
    return Effect.gen(function* () {
      const result = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt, Effect.sync(() => {
        order.push("ready");
      }));
      expect(result.setupContext).toContain('<workspace_setup status="failed">');
      expect(order).toEqual(["ready", "setup"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists repository skills before Drive skills and skips repository skills without a description", () => Effect.gen(function* () {
    const run = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt);
    expect(run.skills.map(({ name, source, path }) => `${name}:${source}:${path}`)).toEqual([
      "deploy:repository:.agents/skills/deploy/SKILL.md",
      "lint:repository:.claude/skills/lint/SKILL.md",
    ]);
    expect(run.setupContext).toContain("<skills>");
    expect(run.setupContext).toContain("- deploy (.agents/skills/deploy/SKILL.md): Use when asked to deploy.");
    expect(run.setupContext).not.toContain("<drive>");
  }).pipe(Effect.provide(sessionWith({
    [`${WORK_DIR}/.agents/skills/deploy/SKILL.md`]: "---\nname: deploy\ndescription: Use when asked to deploy.\n---\nSteps",
    [`${WORK_DIR}/.claude/skills/deploy/SKILL.md`]: "---\nname: deploy\ndescription: Claude copy.\n---\n",
    [`${WORK_DIR}/.claude/skills/lint/SKILL.md`]: "---\nname: lint\ndescription: Use when linting.\n---\n",
    [`${WORK_DIR}/.agents/skills/nodesc/SKILL.md`]: "---\nname: nodesc\n---\n",
    [`${WORK_DIR}/.capy/skills/ignored/SKILL.md`]: "---\nname: ignored\ndescription: x\n---\n",
  }).layer)));

  it.effect("mounts Drive files, reads Drive instructions and skills, and reports Drive changes", () => {
    const { layer } = sessionWith({ [`${WORK_DIR}/.agents/skills/notes/SKILL.md`]: "---\nname: notes\ndescription: Repo notes.\n---\n" });
    const text = (value: string) => Effect.succeed(new TextEncoder().encode(value));
    return Effect.gen(function* () {
      const run = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt, Effect.void, Effect.succeed({
        root: ".autopr/drive/thread-1",
        usedBytes: 2_048,
        quotaBytes: 50 * 1024 * 1024,
        files: [
          { scope: "personal" as const, path: "AGENTS.md", key: "k1", load: text("Always use conventional commits.") },
          { scope: "project" as const, path: "skills/notes/SKILL.md", key: "k2", load: text("---\ndescription: Drive notes.\n---\n") },
          { scope: "project" as const, path: "skills/audit/SKILL.md", key: "k3", load: text("# no frontmatter") },
        ],
      }));
      expect(run.setupContext).toContain('path=".autopr/drive/thread-1/personal/AGENTS.md"');
      expect(run.setupContext).toContain("- .autopr/drive/thread-1/project: this project's drive.");
      expect(run.setupContext).toContain("Always use conventional commits.");
      expect(run.setupContext).toContain("<drive>");
      expect(run.setupContext).toContain("2.0 KB of 50.0 MB used");
      expect(run.skills.map(({ name, source }) => `${name}:${source}`)).toEqual(["audit:drive", "notes:repository"]);

      const unchanged = yield* run.drive!.changes;
      expect(unchanged).toEqual({ upserts: [], deletes: [] });
    }).pipe(Effect.provide(layer));
  });

  it.effect("gives the Pilot its own rules and the crew only the crew rules", () => {
    const text = (value: string) => Effect.succeed(new TextEncoder().encode(value));
    const mount = (pilotRole: "pilot" | "crew") => Effect.succeed({
      root: `.autopr/drive/${pilotRole}`,
      usedBytes: 0,
      quotaBytes: 1_000,
      pilotRole,
      files: [
        { scope: "pilot" as const, path: "AGENTS.md", key: "k1", load: text("Ask before merging.") },
        { scope: "pilot" as const, path: "CREW.md", key: "k2", load: text("Open pull requests as drafts.") },
        { scope: "pilot" as const, path: "skills/release/SKILL.md", key: "k3", load: text("---\ndescription: Release checklist.\n---\n") },
      ],
    });
    return Effect.gen(function* () {
      const pilot = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt, Effect.void, mount("pilot"));
      expect(pilot.setupContext).toContain("Ask before merging.");
      expect(pilot.setupContext).not.toContain("Open pull requests as drafts.");
      expect(pilot.setupContext).toContain("- .autopr/drive/pilot/pilot: the Pilot's drive, shared by the Pilot and its crew.");
      expect(pilot.skills.map(({ name, source }) => `${name}:${source}`)).toEqual(["release:drive"]);

      const crew = yield* makeAgentRun({ workDir: WORK_DIR }, tools, prompt, Effect.void, mount("crew"));
      expect(crew.setupContext).toContain("Open pull requests as drafts.");
      expect(crew.setupContext).not.toContain("Ask before merging.");
    }).pipe(Effect.provide(sessionWith({}).layer));
  });
});
