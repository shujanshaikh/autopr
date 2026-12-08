import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Option, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";

import { authorizeAutopilotPullRequest } from "./autopilot-pull-request";
import { ConvexServer } from "./convex-server";
import { GithubApi, GithubConnectionError, type GithubPullRequestDetail } from "./github-api";
import { GithubAccount } from "./github-oauth-server";
import { type WorkOSAuth, WorkOSSession } from "./workos-session";

const project = { projectId: "project-1", repoFullName: "Acme/App" } as Doc<"projects">;
const thread = { pullRequest: { number: 7, url: "u", branch: "feature" }, featureBranch: "feature" } as Doc<"threads">;
const token = Redacted.make("owner-oauth-token");
const session = WorkOSSession.layerTest(Option.some({
  user: { id: "thread-owner", email: "owner@example.com" } as WorkOSAuth["user"],
  accessToken: Redacted.make("workos-token"),
  sessionId: "session-1",
  organizationId: "org-1",
}));

function verify(options: { canWrite: boolean; headRef: string; headRepository: string }) {
  const requireWriteAccess = vi.fn(() => options.canWrite
    ? Effect.void
    : Effect.fail(new GithubConnectionError({ message: "Write access denied" })));
  const pullRequestDetail = vi.fn(() => Effect.succeed({
    number: 7, headRef: options.headRef, headRepository: options.headRepository,
  } as GithubPullRequestDetail));
  const oauthToken = vi.fn(() => Effect.succeed(token));
  const authorize = authorizeAutopilotPullRequest(project, thread, "acme/app#7").pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("https://autopr.test"))),
    Effect.provide(Layer.mergeAll(
      session,
      Layer.mock(ConvexServer)({}),
      Layer.mock(GithubAccount)({ oauthToken }),
      Layer.mock(GithubApi)({
        requireWriteAccess,
        pullRequestDetail,
        userIdentity: () => Effect.succeed({ username: "owner-gh", name: "Owner", email: "owner@example.com" }),
      }),
    )),
  );
  return { authorize, oauthToken, requireWriteAccess, pullRequestDetail };
}

describe("authorizeAutopilotPullRequest", () => {
  it.effect("rejects a readable PR when the connected thread owner lacks write access", () => Effect.gen(function* () {
    const access = verify({ canWrite: false, headRef: "feature", headRepository: "Acme/App" });
    assert.strictEqual((yield* Effect.flip(access.authorize)).message, "Write access denied");
    assert.deepStrictEqual(access.oauthToken.mock.calls, [["thread-owner"]]);
    assert.deepStrictEqual(access.requireWriteAccess.mock.calls, [[token, "acme", "app", "owner-gh"]]);
    assert.strictEqual(access.pullRequestDetail.mock.calls.length, 0);
  }));

  it.effect("rejects a different branch or the same branch name from another repository", () => Effect.gen(function* () {
    for (const [headRef, headRepository] of [["other", "Acme/App"], ["feature", "Elsewhere/App"]] as const) {
      const access = verify({ canWrite: true, headRef, headRepository });
      assert.include((yield* Effect.flip(access.authorize)).message, "does not match this thread's branch");
    }
  }));

  it.effect("allows the matching PR after checking the owner's permission", () => Effect.gen(function* () {
    const verified = yield* verify({ canWrite: true, headRef: "feature", headRepository: "ACME/APP" }).authorize;
    assert.strictEqual(verified.detail.number, 7);
  }));
});
