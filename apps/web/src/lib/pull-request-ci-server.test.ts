import { it } from "@effect/vitest";
import { Duration, Effect, Fiber, Layer, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, vi } from "vite-plus/test";

import {
  GithubApi,
  GithubApiError,
  GithubConnectionError,
  type GithubCheckAnnotation,
  type GithubPullRequestChecks,
  type GithubPullRequestDetail,
} from "#/lib/github-api";
import { GithubAccount } from "#/lib/github-oauth-server";
import { WorkOSSession } from "#/lib/workos-session";
import { loadThreadPullRequestCiContext } from "./pull-request-ci-server";

const HEAD_SHA = "a".repeat(40);

const baseDetail: GithubPullRequestDetail = {
  id: 1,
  number: 42,
  title: "Fix parser",
  body: "",
  state: "open",
  htmlUrl: "https://github.com/acme/widget/pull/42",
  user: "dev",
  author: { login: "dev" },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  draft: false,
  headRef: "autopr/fix-parser",
  headSha: HEAD_SHA,
  baseRef: "main",
  additions: 5,
  deletions: 2,
  changedFiles: 1,
  commits: 1,
  comments: 0,
  reviewComments: 0,
  mergeable: true,
  mergeableState: "clean",
  requestedReviewers: [],
  labels: [],
};

function makeTestLayer(overrides: {
  pullRequestDetail?: () => Effect.Effect<GithubPullRequestDetail, GithubApiError>;
  pullRequestChecks?: () => Effect.Effect<GithubPullRequestChecks, GithubApiError>;
  checkRunAnnotations?: (checkRunId: number) => Effect.Effect<GithubCheckAnnotation[], GithubApiError>;
  checkRunLogs?: (checkRunId: number) => Effect.Effect<string, GithubApiError>;
  oauthToken?: () => Effect.Effect<Redacted.Redacted<string>, GithubConnectionError>;
} = {}) {
  const githubLayer = Layer.succeed(GithubApi, {
    pullRequestDetail: () => overrides.pullRequestDetail?.() ?? Effect.succeed(baseDetail),
    pullRequestChecks: () => overrides.pullRequestChecks?.() ?? Effect.succeed({
      headSha: HEAD_SHA,
      truncated: false,
      checks: [],
    }),
    checkRunAnnotations: (_token: unknown, _owner: string, _repo: string, id: number) =>
      overrides.checkRunAnnotations?.(id) ?? Effect.succeed([]),
    checkRunLogs: (_token: unknown, _owner: string, _repo: string, id: number) =>
      overrides.checkRunLogs?.(id) ?? Effect.fail(new GithubApiError({ status: 404, message: "Not Found" })),
  } as never);

  const accountLayer = Layer.succeed(GithubAccount, {
    oauthToken: () => overrides.oauthToken?.() ?? Effect.succeed(Redacted.make("gho_test")),
  } as never);

  const sessionLayer = Layer.succeed(WorkOSSession, {
    requireAuth: Effect.succeed({ user: { id: "user-1" }, organizationId: "org-1" }),
  } as never);

  const requestLayer = Layer.succeed(
    HttpServerRequest.HttpServerRequest,
    HttpServerRequest.fromWeb(new Request("https://autopr.test/api/project/p/thread/t/agent")),
  );

  return Layer.mergeAll(githubLayer, accountLayer, sessionLayer, requestLayer);
}

describe("loadThreadPullRequestCiContext", () => {
  it.effect("returns undefined without calling GitHub when the thread has no PR", () => {
    const detailSpy = vi.fn(() => Effect.succeed(baseDetail));
    return loadThreadPullRequestCiContext({
      project: { repoOwner: "acme", repoName: "widget" },
      thread: {},
    }).pipe(
      Effect.map((result) => {
        expect(result).toBeUndefined();
        expect(detailSpy).not.toHaveBeenCalled();
      }),
      Effect.provide(makeTestLayer({ pullRequestDetail: detailSpy })),
    );
  });

  it.effect("loads failing check outputs, annotations, and falls back to Actions job logs only for Actions checks", () => {
    const logsSpy = vi.fn((id: number) =>
      id === 20
        ? Effect.succeed("2026-01-01T00:00:01Z FAIL src/foo.test.ts\n2026-01-01T00:00:02Z AssertionError: boom\n")
        : Effect.fail(new GithubApiError({ status: 404, message: "Not found" })));

    return loadThreadPullRequestCiContext({
      project: { repoOwner: "acme", repoName: "widget" },
      thread: { pullRequestNumber: 42 },
    }).pipe(
      Effect.map((result) => {
        expect(result).toBeDefined();
        expect(result?.checks).toEqual({
          total: 4,
          passed: 1,
          failed: 3,
          pending: 0,
          neutral: 0,
          truncated: false,
        });
        expect(result?.failures).toEqual([
          {
            name: "typecheck",
            description: "failure",
            url: "https://github.com/acme/widget/runs/10",
            summary: "Type errors found",
            annotations: ["src/index.ts:12 [failure]: TS2322 — Type string is not assignable to number"],
          },
          {
            name: "unit-tests",
            description: "failure",
            url: "https://github.com/acme/widget/actions/runs/1/job/20",
            annotations: [".github:1 [failure]: Process completed with exit code 1."],
            logTail: "FAIL src/foo.test.ts\nAssertionError: boom",
          },
          {
            name: "vercel",
            description: "failure",
            url: "https://vercel.com/deploy/30",
          },
        ]);
        expect(logsSpy).toHaveBeenCalledTimes(1);
        expect(logsSpy).toHaveBeenCalledWith(20);
      }),
      Effect.provide(makeTestLayer({
        pullRequestChecks: () => Effect.succeed({
          headSha: HEAD_SHA,
          truncated: false,
          checks: [
            { id: "check:1", checkRunId: 1, name: "lint", status: "success", description: "success", url: null },
            {
              id: "check:10",
              checkRunId: 10,
              isGithubActions: true,
              name: "typecheck",
              status: "failure",
              description: "failure",
              url: "https://github.com/acme/widget/runs/10",
              output: { title: "Type errors found" },
            },
            {
              id: "check:20",
              checkRunId: 20,
              isGithubActions: true,
              name: "unit-tests",
              status: "failure",
              description: "failure",
              url: "https://github.com/acme/widget/actions/runs/1/job/20",
            },
            {
              id: "check:30",
              checkRunId: 30,
              name: "vercel",
              status: "failure",
              description: "failure",
              url: "https://vercel.com/deploy/30",
            },
          ],
        }),
        checkRunAnnotations: (id) => id === 10
          ? Effect.succeed([{
              path: "src/index.ts",
              startLine: 12,
              endLine: 12,
              level: "failure",
              title: "TS2322",
              message: "Type string is not assignable to number",
            }])
          : id === 20
            ? Effect.succeed([{
                path: ".github",
                startLine: 1,
                endLine: 1,
                level: "failure",
                message: "Process completed with exit code 1.",
              }])
            : Effect.succeed([]),
        checkRunLogs: logsSpy,
      })),
    );
  });

  it.effect("keeps check counts and failure names when per-check detail enrichment times out", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(loadThreadPullRequestCiContext({
        project: { repoOwner: "acme", repoName: "widget" },
        thread: { pullRequestNumber: 42 },
      }));
      yield* TestClock.adjust(Duration.seconds(3));
      const result = yield* Fiber.join(fiber);

      expect(result?.checks).toEqual({
        total: 1,
        passed: 0,
        failed: 1,
        pending: 0,
        neutral: 0,
        truncated: false,
      });
      expect(result?.failures).toEqual([
        {
          name: "slow-job",
          description: "failure",
          url: "https://github.com/acme/widget/actions/runs/1/job/50",
        },
      ]);
    }).pipe(Effect.provide(makeTestLayer({
      pullRequestChecks: () => Effect.succeed({
        headSha: HEAD_SHA,
        truncated: false,
        checks: [{
          id: "check:50",
          checkRunId: 50,
          isGithubActions: true,
          name: "slow-job",
          status: "failure",
          description: "failure",
          url: "https://github.com/acme/widget/actions/runs/1/job/50",
        }],
      }),
      checkRunLogs: () => Effect.never,
    }))));

  it.effect("skips check fetches for merged pull requests", () => {
    const checksSpy = vi.fn(() => Effect.succeed({ headSha: HEAD_SHA, truncated: false, checks: [] }));
    return loadThreadPullRequestCiContext({
      project: { repoOwner: "acme", repoName: "widget" },
      thread: { pullRequestNumber: 42 },
    }).pipe(
      Effect.map((result) => {
        expect(result?.state).toBe("merged");
        expect(result?.failures).toEqual([]);
        expect(checksSpy).not.toHaveBeenCalled();
      }),
      Effect.provide(makeTestLayer({
        pullRequestDetail: () => Effect.succeed({ ...baseDetail, state: "closed", mergedAt: "2026-01-02T00:00:00Z" }),
        pullRequestChecks: checksSpy,
      })),
    );
  });

  it.effect("fails open and returns undefined when GitHub is disconnected", () =>
    loadThreadPullRequestCiContext({
      project: { repoOwner: "acme", repoName: "widget" },
      thread: { pullRequestNumber: 42 },
    }).pipe(
      Effect.map((result) => {
        expect(result).toBeUndefined();
      }),
      Effect.provide(makeTestLayer({
        oauthToken: () => Effect.fail(new GithubConnectionError({ message: "Connect GitHub to continue." })),
      })),
    ));
});
