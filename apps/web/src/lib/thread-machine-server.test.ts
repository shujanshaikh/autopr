import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { Sandboxes, type SandboxHandle, type SdkSandboxHandle } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Layer, Option } from "effect";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vite-plus/test";
import { HttpServerRequest } from "effect/http";

import { ConvexServer } from "./convex-server";
import { GithubConnectionError } from "./github-api";
import { GithubAccount, GithubApp } from "./github-oauth-server";
import { prepareThreadMachine } from "./thread-machine-server";
import { WorkOSSession } from "./workos-session";

const project = {
  projectId: "project-1",
  repoOwner: "acme",
  repoName: "widget",
  sandboxStatus: "ready",
  sandboxId: "base-1",
  sandboxProvider: "daytona",
} as Doc<"projects">;

const deleted = {
  threadId: "thread-1",
  projectId: "project-1",
  workspaceMode: "worktree",
  worktreeStatus: "ready",
  sandboxSource: "snapshot",
  sandboxId: "gone-1",
  sandboxProvider: "daytona",
  baseBranch: "main",
  featureBranch: "autopr/fix",
  worktreePath: "/home/widget",
  headSha: "old",
} as Doc<"threads">;

const recreated = { ...deleted, sandboxId: "machine-2", sandboxSync: "restore" } as Doc<"threads">;

function harness(options: { pushed: boolean; fetchFails?: boolean; claimed?: boolean; replacedConcurrently?: boolean; run?: (command: string, cwd?: string) => Promise<unknown> }) {
  const commands: string[] = [];
  const convexCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let current = deleted;
  const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
    "projectActions:forgetMissingThreadMachine": () => {
      if (options.replacedConcurrently) {
        current = { ...recreated, sandboxSync: undefined };
        return false;
      }
      current = { ...deleted, sandboxId: undefined, worktreeStatus: "pending" } as Doc<"threads">;
      return true;
    },
    "projectActions:resolveThreadWorkspace": () => {
      current = recreated;
      return { workspaceMode: "worktree", baseBranch: "main", featureBranch: "autopr/fix", worktreePath: "/home/widget", headSha: "base" };
    },
    "threads:get": () => current,
    "threads:reserveThreadSandbox": () => null,
    "threads:claimThreadMachineSync": () => !options.claimed,
    "threads:releaseThreadMachineSync": () => null,
    "threads:completeThreadMachineSync": () => null,
  };
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.suspend(() => {
    const name = getFunctionName(ref);
    convexCalls.push({ name, args });
    const answer = answers[name];
    return answer ? Effect.sync(() => answer(args)) : Effect.die(new Error(`Unexpected Convex call ${name}`));
  });
  const sdk = {
    run: options.run ?? (async (raw: string) => {
      const command = raw.replace(/^export GIT_TERMINAL_PROMPT='0'; /, "");
      commands.push(command);
      if (command.startsWith("git ls-remote")) return { exitCode: 0, stdout: options.pushed ? "f00\trefs/heads/autopr/fix\n" : "" };
      if (command.startsWith("git fetch") && options.fetchFails) return { exitCode: 128, stdout: "", output: "fatal: could not read" };
      if (command === "git rev-parse --short HEAD") return { exitCode: 0, stdout: "f00ba12\n" };
      if (command === "git rev-parse HEAD") return { exitCode: 0, stdout: "f00ba12f00\n" };
      if (command.includes("@{upstream}")) return options.pushed ? { exitCode: 0, stdout: "origin/autopr/fix\n" } : { exitCode: 128, stdout: "" };
      if (command.startsWith("git rev-parse --verify --quiet")) return { exitCode: 0, stdout: "f00ba12f00\n" };
      return { exitCode: 0, stdout: "" };
    }),
  } as unknown as SdkSandboxHandle;
  const sandbox = { provider: "daytona", id: "machine-2" } as SandboxHandle;
  const layer = Layer.mergeAll(
    Layer.succeed(ConvexServer, { query: call, mutation: call, action: call } as unknown as ConvexServer["Service"]),
    Layer.mock(Sandboxes)({ connect: () => Effect.succeed({ sandbox, sdk }) }),
    Layer.mock(GithubApp)({ repositoryToken: () => Effect.fail(new GithubConnectionError({ message: "App not installed" })) }),
    Layer.mock(GithubAccount)({}),
    WorkOSSession.layerTest(Option.none()),
  );
  return {
    commands,
    convexCalls,
    layer: Layer.merge(layer, Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("http://autopr.test/")))),
  };
}

describe("prepareThreadMachine", () => {
  it.effect("recreates a machine that was deleted while asleep and restores the pushed branch from origin", () => {
    const { commands, convexCalls, layer } = harness({ pushed: true });
    return Effect.gen(function* () {
      const prepared = yield* prepareThreadMachine(project, deleted);

      expect(prepared.sandbox).toEqual({ sandboxId: "machine-2", sandboxProvider: "daytona" });
      expect(commands).toContain("git checkout -q -B 'autopr/fix' 'refs/remotes/origin/autopr/fix'");
      expect(prepared.machineContext).toContain("post-setup snapshot");
      expect(prepared.machineContext).toContain("restored from origin at f00ba12");
      expect(convexCalls.find((entry) => entry.name === "threads:completeThreadMachineSync")?.args).toEqual({
        threadId: "thread-1", sandboxId: "machine-2", headSha: "f00ba12f00", upstreamBranch: "origin/autopr/fix",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses the latest machine even when the missing-machine check returned false", () => {
    const { convexCalls, layer } = harness({ pushed: true, replacedConcurrently: true });
    return Effect.gen(function* () {
      const prepared = yield* prepareThreadMachine(project, deleted);

      expect(prepared.sandbox.sandboxId).toBe("machine-2");
      expect(convexCalls.map((entry) => entry.name)).toEqual([
        "projectActions:forgetMissingThreadMachine",
        "threads:get",
        "threads:reserveThreadSandbox",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("tells the agent when the deleted machine's branch was never pushed", () => {
    const { commands, layer } = harness({ pushed: false });
    return Effect.gen(function* () {
      const prepared = yield* prepareThreadMachine(project, deleted);

      expect(prepared.machineContext).toContain("was never pushed, so all of its earlier work was lost");
      expect(commands).toContain("git merge -q --ff-only 'refs/remotes/origin/main'");
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses to start the turn when the branch cannot be restored, so new work never overwrites it later", () => {
    const { convexCalls, layer } = harness({ pushed: true, fetchFails: true });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(prepareThreadMachine(project, deleted));

      expect(error).toMatchObject({ code: "THREAD_MACHINE_RESTORE_FAILED", status: 409 });
      expect(convexCalls.map((entry) => entry.name)).not.toContain("threads:completeThreadMachineSync");
      expect(convexCalls.map((entry) => entry.name)).toContain("threads:releaseThreadMachineSync");
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not let a second request reset a branch that another request is restoring", () => {
    const { commands, layer } = harness({ pushed: true, claimed: true });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(prepareThreadMachine(project, deleted));

      expect(error).toMatchObject({ code: "THREAD_MACHINE_RESTORING" });
      expect(commands).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("restores and tracks a pushed branch in a real single-branch clone", () => {
    const root = mkdtempSync(join(tmpdir(), "autopr-restore-"));
    roots.push(root);
    const git = (cwd: string, args: string) => {
      const result = spawnSync("bash", ["-c", `git ${args}`], { cwd, encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    git(root, "init -q --bare -b main origin.git");
    git(root, "clone -q origin.git seed");
    const seed = join(root, "seed");
    git(seed, "-c user.name=a -c user.email=a@a commit -q --allow-empty -m base && git push -q origin HEAD:main");
    git(seed, "checkout -q -b autopr/fix && git -c user.name=a -c user.email=a@a commit -q --allow-empty -m work && git push -q origin autopr/fix");
    const pushedSha = git(seed, "rev-parse HEAD");
    git(root, "clone -q --single-branch --branch main origin.git widget");
    const clone = join(root, "widget");
    const run = async (command: string) => {
      const result = spawnSync("bash", ["-c", command], { cwd: clone, encoding: "utf8" });
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr };
    };
    const { convexCalls, layer } = harness({ pushed: true, run });
    return Effect.gen(function* () {
      yield* prepareThreadMachine(project, deleted);

      expect(git(clone, "rev-parse HEAD")).toBe(pushedSha);
      expect(git(clone, "rev-parse --abbrev-ref '@{upstream}'")).toBe("origin/autopr/fix");
      expect(convexCalls.find((entry) => entry.name === "threads:completeThreadMachineSync")?.args).toMatchObject({
        headSha: pushedSha, upstreamBranch: "origin/autopr/fix",
      });
    }).pipe(Effect.provide(layer));
  });
});

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
