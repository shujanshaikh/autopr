import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/autopilot-server", () => ({ asServer: <A>(effect: A) => effect }));

import {
  SandboxError,
  Sandboxes,
  SandboxPlanRequired,
  SandboxProviderFailure,
  SandboxRefused,
  type SandboxHandle,
  type SdkSandboxHandle,
} from "@autopr/agent/sandbox";
import { assert, describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Exit, Layer, Option, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";

import { ConvexServer } from "./convex-server";
import { GithubAccount, GithubApp } from "./github-oauth-server";
import { buildSetupSnapshot } from "./setup-snapshot-server";
import { WorkOSSession } from "./workos-session";

const project = {
  projectId: "project-1",
  repoOwner: "acme",
  repoName: "widget",
  repoFullName: "acme/widget",
  cloneUrl: "https://github.com/acme/widget.git",
};

function build(save: Effect.Effect<string, SandboxError>) {
  const deleted: string[] = [];
  const recorded: unknown[] = [];
  const sdk = {
    run: async (command: string) => {
      const stdout = command.includes("autopr-setup.done") ? "ran 0 /tmp/setup.log\n" : command.includes("rev-parse --verify") ? "setup-hash\n" : "";
      return { exitCode: 0, stdout, stderr: "", output: stdout };
    },
    files: { write: async () => undefined, remove: async () => undefined },
  } as unknown as SdkSandboxHandle;
  const sandbox: SandboxHandle = { id: "builder-1", name: undefined, labels: {}, keepAlive: Effect.void, attach: Effect.succeed(sdk) };
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.sync(() => {
    if (getFunctionName(ref) === "projects:get") return project;
    recorded.push(args.snapshot);
    return null;
  });
  return buildSetupSnapshot({ authorId: "owner", projectId: "project-1", baseBranch: "main" }).pipe(
    Effect.exit,
    Effect.map((exit) => ({ exit, deleted, recorded })),
    Effect.provide(Layer.mergeAll(
      Layer.succeed(ConvexServer, { query: call, mutation: call, action: call } as unknown as ConvexServer["Service"]),
      Layer.mock(Sandboxes)({
        connect: () => Effect.succeed({ sandbox, sdk }),
        snapshot: () => save,
        delete: (sandboxId) => Effect.sync(() => {
          deleted.push(sandboxId);
        }),
      }),
      Layer.mock(GithubApp)({ repositoryTokenForFullName: () => Effect.succeed(Redacted.make("token")) }),
      Layer.mock(GithubAccount)({}),
      WorkOSSession.layerTest(Option.none()),
      Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("http://autopr.test/"))),
    )),
  );
}

describe("buildSetupSnapshot", () => {
  it.effect("records the saved snapshot and deletes the builder machine", () => Effect.gen(function* () {
    const { exit, deleted, recorded } = yield* build(Effect.succeed("snapshot-1"));
    assert.isTrue(Exit.isSuccess(exit));
    expect(recorded).toEqual([{ snapshotId: "snapshot-1", setupHash: "setup-hash", createdAt: 0 }]);
    expect(deleted).toEqual(["builder-1"]);
  }));

  it.effect("finishes without a snapshot when the Boat plan does not include them", () => Effect.gen(function* () {
    const { exit, deleted, recorded } = yield* build(Effect.fail(new SandboxError({ reason: new SandboxPlanRequired({ message: "plan_required" }) })));
    assert.isTrue(Exit.isSuccess(exit));
    expect(recorded).toEqual([]);
    expect(deleted).toEqual(["builder-1"]);
  }));

  it.effect("fails when the save fails for any other reason, so the next thread tries again", () => Effect.gen(function* () {
    for (const reason of [new SandboxProviderFailure({ message: "Boat is down" }), new SandboxRefused({ message: "Connect your Boat account" })]) {
      const { exit, deleted, recorded } = yield* build(Effect.fail(new SandboxError({ reason })));
      assert.isTrue(Exit.isFailure(exit));
      expect(recorded).toEqual([]);
      expect(deleted).toEqual(["builder-1"]);
    }
  }));
});
