import { expect, vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("./autopilot-trigger", { spy: true });

import { ChatGPTHandler } from "@autopr/chatgpt/server";
import { ComputerUse, Sandboxes } from "@autopr/agent/sandbox";
import { describe, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Layer } from "effect";
import { HttpServerRequest } from "effect/http";

import { dispatchClaimedReview } from "./autopilot-server";
import { triggerAutopilotForThread, triggerPullRequestReview } from "./autopilot-trigger";
import { ConvexServer } from "./convex-server";
import { GithubApi } from "./github-api";
import { GithubAccount, GithubApp } from "./github-oauth-server";
import { GrokAccounts } from "./grok-auth-runtime-server";
import { runPullRequestReview } from "./pr-review-agent-server";
import { WorkOSClient } from "./workos-client";
import { WorkOSSession } from "./workos-session";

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
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    );
    expect(call.mock.calls.map(([ref, args]) => [getFunctionName(ref), args])).toEqual([["autopilot:recordReview", failed]]);
    expect(triggerAutopilotForThread).toHaveBeenLastCalledWith(claim, "completed");
  }));

  it.effect("schedules another evaluation after the review worker records a failure", () => Effect.gen(function* () {
    const { call, layer } = fakeReviewStorage();
    vi.mocked(triggerAutopilotForThread).mockResolvedValueOnce({} as never);
    const result = yield* runPullRequestReview(claim).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      Effect.provide(Layer.mergeAll(
        layer,
        Layer.mock(Sandboxes)({}),
        Layer.mock(ComputerUse)({}),
        Layer.mock(WorkOSSession)({}),
        WorkOSClient.layerTest({}),
        Layer.mock(ChatGPTHandler)({}),
        Layer.mock(GrokAccounts)({}),
        Layer.mock(GithubApi)({}),
        Layer.mock(GithubAccount)({}),
        Layer.mock(GithubApp)({}),
      )),
    );
    expect(result).toBe("failed");
    expect(call.mock.calls.map(([ref, args]) => [getFunctionName(ref), args]).at(-1)).toEqual(["autopilot:recordReview", failed]);
    expect(triggerAutopilotForThread).toHaveBeenLastCalledWith(claim, "completed");
  }));
});
