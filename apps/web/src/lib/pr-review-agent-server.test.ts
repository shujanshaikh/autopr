import { expect, vi } from "vite-plus/test";
import { BoatApi } from "@autopr/agent/sandbox";

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("./autopilot-trigger", { spy: true });
const reviewer = vi.hoisted(() => ({ model: undefined as unknown, selection: undefined as unknown }));
vi.mock("./agent-model-server", async () => {
  const { Effect } = await import("effect");
  return {
    userModel: (_userId: string, selection: unknown) => {
      reviewer.selection = selection;
      return Effect.succeed({ model: reviewer.model });
    },
  };
});
vi.mock("./harness-catalog-server", async () => {
  const { Effect } = await import("effect");
  const { parseModelCatalog } = await import("@autopr/backend/convex/lib/agentModels");
  return {
    modelCatalog: Effect.succeed(parseModelCatalog({
      "claude-code": { default: "sonnet", models: [{ id: "sonnet", sdkId: "claude-sonnet-5", label: "Sonnet", credentialIds: ["anthropic-api-key"] }] },
    })),
  };
});

import { describe, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Layer, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";

import { dispatchClaimedReview } from "./autopilot-server";
import { triggerAutopilotForThread, triggerPullRequestReview } from "./autopilot-trigger";
import { ConvexServer } from "./convex-server";
import { GithubApi, GithubApiError, type GithubPullRequestFile } from "./github-api";
import { pullRequestReviewOutcome } from "./pr-review-agent";
import { postPullRequestReview, reviewOnFork } from "./pr-review-agent-server";
import { saveHarnessKey } from "./harness-keys-server";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";
import { Sandboxes, type SandboxHandle } from "@autopr/agent/sandbox";
import { memorySession, promptText, scriptedModel } from "@autopr/agent/testing";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";

const claim = {
  threadId: "thread-1",
  authorId: "owner",
  pullRequestKey: "acme/app#7",
  headSha: "abc",
  claimedAt: 100,
};
const request = HttpServerRequest.fromWeb(new Request("https://autopr.test"));

function fakeReviewStorage() {
  const call = vi.fn((ref: FunctionReference<"query" | "mutation">, _args: Record<string, unknown>) => Effect.sync(() => {
    switch (getFunctionName(ref)) {
      case "threads:get":
        return {
          threadId: claim.threadId,
          projectId: "project-1",
          autopilot: {
            enabled: true,
            pullRequestKey: claim.pullRequestKey,
            headSha: claim.headSha,
            review: { headSha: claim.headSha, status: "running", updatedAt: claim.claimedAt },
          },
        };
      case "projects:get":
        return null;
      case "autopilot:recordReview":
        return true;
      default:
        throw Error(`Unexpected Convex call ${getFunctionName(ref)}`);
    }
  }));
  const layer = Layer.succeed(ConvexServer, { query: call, mutation: call } as unknown as ConvexServer["Service"]);
  return { call, layer };
}

const failed = {
  threadId: claim.threadId,
  headSha: claim.headSha,
  claimedAt: claim.claimedAt,
  status: "failed",
  findings: [],
};

describe("review attempt recovery", () => {
  it.effect("fails the claimed review and schedules another evaluation if dispatch throws", () => Effect.gen(function* () {
    const { call, layer } = fakeReviewStorage();
    vi.mocked(triggerPullRequestReview).mockRejectedValueOnce(new Error("Could not start task"));
    vi.mocked(triggerAutopilotForThread).mockResolvedValueOnce({} as never);
    yield* dispatchClaimedReview(claim).pipe(
      Effect.provide(layer),
      Effect.provideService(BoatApi, {} as BoatApi["Service"]),
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    );
    expect(call.mock.calls.map(([ref, args]) => [getFunctionName(ref), args])).toEqual([["autopilot:recordReview", failed]]);
    expect(triggerAutopilotForThread).toHaveBeenLastCalledWith(claim, "completed");
  }));
});

describe("postPullRequestReview", () => {
  it.effect("retries a rejected inline review as a body-only review with every finding", () => Effect.gen(function* () {
    const publish = vi.fn<GithubApi["Service"]["createPullRequestReview"]>()
      .mockReturnValueOnce(Effect.fail(new GithubApiError({ status: 422, message: "Invalid line" })))
      .mockReturnValueOnce(Effect.void);
    const changedFile: GithubPullRequestFile = {
      filename: "src/app.ts", status: "modified", additions: 1, deletions: 1, changes: 2, patch: "@@ -1 +1 @@\n-old\n+new", blobUrl: "u",
    };
    const outcome = pullRequestReviewOutcome({ summary: "Found a crash", findings: [
      { path: "src/app.ts", line: 1, severity: "blocking", body: "Dereferences null." },
      { severity: "nit", body: "Simplify the return." },
    ] }, [changedFile], claim.headSha);
    yield* postPullRequestReview(Redacted.make("review-token"), "acme", "app", 7, outcome).pipe(
      Effect.provide(Layer.mock(GithubApi)({ createPullRequestReview: publish })),
    );
    expect(publish.mock.calls).toHaveLength(2);
    expect(publish.mock.calls[0]?.[4].comments).toHaveLength(1);
    const fallback = publish.mock.calls[1]?.[4];
    expect(fallback).toMatchObject({ commitId: claim.headSha, comments: [] });
    expect(fallback?.body).toContain("`src/app.ts:1`: Dereferences null.");
    expect(fallback?.body).toContain("Simplify the return.");
  }));
});

describe("reviewOnFork", () => {
  it.effect("says a thread on a device cannot be reviewed, without touching the device", () => Effect.gen(function* () {
    const thread = { threadId: "thread-1", authorId: "owner", sandboxId: "dock:device-1:thread-1", deviceId: "device-1", worktreePath: "/home/ada/.autopr/worktrees/thread-1/app" } as Doc<"threads">;
    const error = yield* reviewOnFork(thread, undefined, { number: 7, headSha: "def456" }, "Diff").pipe(
      Effect.provide(Layer.mock(Sandboxes)({})),
      Effect.provide(fakeWorkOSLayer),
      Effect.flip,
    );
    expect(error).toMatchObject({ _tag: "ReviewUnavailable", message: expect.stringContaining("on a device") });
  }));

  it.live("reviews the pull request's head on a copy of the machine with read-only tools, then deletes the copy", () => Effect.gen(function* () {
    resetFakeVault();
    const commands: string[] = [];
    const git = ({ args, stdout }: { args: string[]; stdout: (text: string) => void }) => {
      commands.push(`git ${args.join(" ")}`);
      if (args[0] === "rev-parse") stdout("abc123\n");
      return 0;
    };
    const parent = yield* Effect.promise(() => memorySession({ workDir: "/workspace" }));
    const copy = yield* Effect.promise(() => memorySession({ handlers: { set: () => 0, git }, workDir: "/workspace" }));
    const fork: SandboxHandle = { ...copy.sandbox, id: "fork-1" };
    const deleted: string[] = [];
    const model = scriptedModel(
      { tool: "run", id: "call-1", input: { command: "git show --stat HEAD" } },
      { text: '{"summary":"Looks right","findings":[]}' },
    );
    reviewer.model = model;
    yield* saveHarnessKey("owner", "anthropic", "sk-ant-review-0001").pipe(Effect.provide(fakeWorkOSLayer));
    const thread = { threadId: "thread-1", authorId: "owner", sandboxId: "machine-1", worktreePath: "/workspace", agentProvider: "anthropic", agentModel: "claude-sonnet-5" } as Doc<"threads">;

    const reply = yield* reviewOnFork(thread, undefined, { number: 7, headSha: "def456" }, "Diff:\n+new line").pipe(
      Effect.provide(Layer.mock(Sandboxes)({
        start: () => Effect.succeed(parent.sandbox),
        session: () => Effect.succeed(parent),
        fork: () => Effect.succeed(fork),
        connect: () => Effect.succeed({ sandbox: fork, sdk: copy.sdk }),
        delete: (sandboxId) => Effect.sync(() => void deleted.push(sandboxId)),
      })),
      Effect.provide(fakeWorkOSLayer),
    );

    expect(reply).toBe('{"summary":"Looks right","findings":[]}');
    expect(reviewer.selection).toEqual({ provider: "anthropic", model: "claude-sonnet-5" });
    expect(commands).toEqual(expect.arrayContaining([
      expect.stringContaining("fetch --no-tags --force origin +refs/pull/7/head:refs/remotes/origin/autopr-review-7"),
      "git checkout -q --detach def456",
      "git show --stat HEAD",
    ]));
    expect(promptText(model, 0)).toContain("You are Autopr's pull request reviewer");
    expect(promptText(model, 0)).toContain("+new line");
    expect(model.doStreamCalls[0]?.tools?.map((tool) => tool.name)).not.toContain("edit_file");
    expect(deleted).toEqual(["fork-1"]);
  }));
});
