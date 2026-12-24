import { Effect, Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { GithubApi, pullRequestChecksView } from "./github-api";

function github<A, E>(call: (api: GithubApi["Service"], token: Redacted.Redacted<string>) => Effect.Effect<A, E>) {
  return Effect.runPromise(GithubApi.use((api) => call(api, Redacted.make("token"))).pipe(
    Effect.provide(GithubApi.layer.pipe(Layer.provide(FetchHttpClient.layer))),
    Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
  ));
}

const resolveGithubPullRequest = (_token: string, owner: string, repo: string, number: number) =>
  github((api, token) => api.resolvePullRequest(token, owner, repo, number));
const fetchGithubPullRequestFiles = (_token: string, owner: string, repo: string, number: number, headSha: string) =>
  github((api, token) => api.pullRequestFiles(token, owner, repo, number, headSha));
const fetchGithubPullRequestTimeline = (_token: string, owner: string, repo: string, number: number) =>
  github((api, token) => api.pullRequestTimeline(token, owner, repo, number));
const fetchGithubPullRequestChecks = (_token: string, owner: string, repo: string, headSha: string) =>
  github((api, token) => api.pullRequestChecks(token, owner, repo, headSha));

function response(data: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const basePull = {
  number: 42,
  title: "Improve retries",
  state: "open" as const,
  merged_at: null,
  draft: false,
  html_url: "https://github.com/acme/widget/pull/42",
  user: { login: "octocat" },
  head: {
    ref: "retry-fix",
    sha: "a".repeat(40),
    repo: { id: 1, full_name: "acme/widget", clone_url: "https://github.com/acme/widget.git" },
  },
  base: {
    ref: "main",
    sha: "b".repeat(40),
    repo: { id: 1, full_name: "acme/widget", clone_url: "https://github.com/acme/widget.git" },
  },
};

describe("resolveGithubPullRequest", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("resolves a fork PR without assuming push permission", async () => {
    const forkPull = {
      ...basePull,
      head: {
        ...basePull.head,
        repo: { id: 2, full_name: "contributor/widget", clone_url: "https://github.com/contributor/widget.git" },
      },
    };
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response(forkPull))
      .mockResolvedValueOnce(response({ permissions: { push: false } }))
      .mockResolvedValueOnce(response({ name: "retry-fix" })));

    await expect(resolveGithubPullRequest("token", "acme", "widget", 42)).resolves.toMatchObject({
      isFork: true,
      head: { repositoryFullName: "contributor/widget", canPush: false },
    });
  });

  it("reports a deleted source branch without hiding the preview", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response(basePull))
      .mockResolvedValueOnce(response({ permissions: { push: true } }))
      .mockResolvedValueOnce(response({ message: "Not Found" }, 404)));
    await expect(resolveGithubPullRequest("token", "acme", "widget", 42)).resolves.toMatchObject({
      head: { branchAvailable: false },
    });
  });
});

describe("pull request review data", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("counts unresolved current threads past the first page", async () => {
    const page = (
      nodes: Array<{ isResolved: boolean; isOutdated: boolean }>,
      endCursor: string | null,
    ) =>
      response({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: nodes.map((node) => ({ comments: { nodes: [] }, ...node })),
                pageInfo: { hasNextPage: endCursor !== null, endCursor },
              },
            },
          },
        },
      });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(page([{ isResolved: true, isOutdated: false }], "page-2"))
      .mockResolvedValueOnce(
        page(
          [
            { isResolved: false, isOutdated: false },
            { isResolved: false, isOutdated: true },
          ],
          null,
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      github((api, token) => api.unresolvedReviewThreads(token, "acme", "widget", 42)),
    ).resolves.toBe(1);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
      variables: { cursor: "page-2" },
    });
  });

  it("checks the head while the first page of files loads", async () => {
    let releaseHead!: () => void;
    const headChecked = new Promise<void>((resolve) => { releaseHead = resolve; });
    const fetchMock = vi.fn(async (url: URL | string) => {
      if (new URL(url).pathname.endsWith("/files")) {
        releaseHead();
        return response([{ filename: "a.ts", status: "modified", additions: 1, deletions: 0, changes: 1, blob_url: "" }]);
      }
      if (fetchMock.mock.calls.length === 1) await headChecked;
      return response(basePull);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchGithubPullRequestFiles("token", "acme", "widget", 42, basePull.head.sha))
      .resolves.toMatchObject([{ filename: "a.ts" }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("rejects files when the head changes during pagination", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(basePull))
      .mockResolvedValueOnce(response([], 200, { Link: '<https://api.github.com/next>; rel="next"' }))
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response({ ...basePull, head: { ...basePull.head, sha: "c".repeat(40) } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchGithubPullRequestFiles("token", "acme", "widget", 42, basePull.head.sha))
      .rejects.toMatchObject({ status: 409 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("combines commits, comments, and reviews in chronological order", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response([{
        sha: "a".repeat(40),
        html_url: "https://github.com/acme/widget/commit/a",
        author: { login: "octocat" },
        commit: { message: "Fix retries\n\nKeep backoff bounded.", author: { name: "Octo Cat", date: "2026-01-02T00:00:00Z" } },
      }]))
      .mockResolvedValueOnce(response([{
        id: 1,
        html_url: "https://github.com/acme/widget/pull/42#issuecomment-1",
        body: "Can we cover the timeout?",
        created_at: "2026-01-01T00:00:00Z",
        user: { login: "reviewer" },
      }]))
      .mockResolvedValueOnce(response([
        {
          id: 2,
          html_url: "https://github.com/acme/widget/pull/42#pullrequestreview-2",
          body: null,
          state: "APPROVED",
          submitted_at: "2026-01-03T00:00:00Z",
          user: { login: "maintainer" },
        },
        {
          id: 3,
          html_url: "https://github.com/acme/widget/pull/42#pullrequestreview-3",
          body: null,
          state: "PENDING",
          submitted_at: null,
          user: { login: "reviewer" },
        },
      ]))
      .mockResolvedValueOnce(response([{
        id: 4,
        html_url: "https://github.com/acme/widget/pull/42#discussion_r4",
        body: "Handle cancellation here.",
        created_at: "2026-01-04T00:00:00Z",
        user: { login: "reviewer" },
        path: "src/retry.ts",
        line: null,
      }])));

    const timeline = await fetchGithubPullRequestTimeline("token", "acme", "widget", 42);
    expect(timeline.map((item) => item.kind)).toEqual(["comment", "commit", "review", "review-comment"]);
    expect(timeline[3]).toMatchObject({ kind: "review-comment", path: "src/retry.ts", body: "Handle cancellation here." });
    expect(timeline[3]).not.toHaveProperty("line");
    expect(timeline[2]).toMatchObject({ state: "approved", body: "" });
    expect(timeline).not.toContainEqual(expect.objectContaining({ id: "review:3" }));
  });
});

describe("pull request checks", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("combines check runs and the latest legacy status per context", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ check_runs: [
        { id: 1, name: "test", status: "completed", conclusion: "success", html_url: "https://github.com/check/1" },
        { id: 2, name: "lint", status: "in_progress", conclusion: null, html_url: null },
        { id: 3, name: "build", status: "completed", conclusion: "timed_out", html_url: null },
        { id: 4, name: "optional", status: "completed", conclusion: "skipped", html_url: null },
      ] }))
      .mockResolvedValueOnce(response([
        { id: 6, context: "deploy", state: "success", description: "Ready", target_url: "https://example.com/deploy" },
        { id: 5, context: "deploy", state: "failure", description: "Old attempt", target_url: null },
      ]));
    vi.stubGlobal("fetch", fetchMock);
    const result = await fetchGithubPullRequestChecks("token", "acme", "widget", basePull.head.sha);
    expect(result.checks.map((check) => check.status)).toEqual(["success", "pending", "failure", "neutral", "success"]);
    expect(result).toMatchObject({ headSha: basePull.head.sha, truncated: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(`/commits/${basePull.head.sha}/check-runs`);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain(`/commits/${basePull.head.sha}/statuses`);
  });

  it("reads check 101 and keeps only the newest status per context across pages", async () => {
    const runs = Array.from({ length: 100 }, (_, id) => ({
      id, name: `test-${id}`, status: "completed", conclusion: "success", html_url: null,
    }));
    const deploy = { id: 3, context: "Deploy", state: "success", description: null, target_url: null };
    vi.stubGlobal("fetch", vi.fn(async (url: URL | string) => {
      const { pathname, searchParams } = new URL(url);
      const next = { Link: `<${url}&page=2>; rel="next"` };
      if (pathname.endsWith("/check-runs")) {
        return searchParams.has("page")
          ? response({ check_runs: [{ ...runs[0], id: 100, name: "build", conclusion: "failure" }] })
          : response({ check_runs: runs }, 200, next);
      }
      return searchParams.has("page")
        ? response([{ ...deploy, id: 2, context: "deploy", state: "failure" }, { ...deploy, id: 1, context: "preview", state: "pending" }])
        : response([deploy], 200, next);
    }));

    const result = await fetchGithubPullRequestChecks("token", "acme", "widget", basePull.head.sha);
    expect(result.truncated).toBe(false);
    expect(result.checks.slice(100).map(({ name, status }) => [name, status])).toEqual([
      ["build", "failure"], ["Deploy", "success"], ["preview", "pending"],
    ]);
  });

  describe.each(["check-runs", "statuses"])("%s pagination", (endpoint) => {
    function mockPages(ids: number[]) {
      vi.stubGlobal("fetch", vi.fn(async (url: URL | string) => {
        const current = new URL(url);
        const runs = current.pathname.endsWith("/check-runs");
        if (!current.pathname.endsWith(`/${endpoint}`)) return response(runs ? { check_runs: [] } : []);
        const page = Number(current.searchParams.get("page") ?? 1);
        const id = ids[page - 1];
        current.searchParams.set("page", String(page + 1));
        const headers = page < ids.length ? { Link: `<${current}>; rel="next"` } : undefined;
        return response(runs
          ? { check_runs: [{ id, name: `test-${id}`, status: "completed", conclusion: "success", html_url: null }] }
          : [{ id, context: `test-${id}`, state: "success", description: null, target_url: null }], 200, headers);
      }));
    }

    it.each([5, 6])("keeps page five and reports whether more remain with %i pages", async (count) => {
      mockPages([1, 2, 3, 4, 5, 6].slice(0, count));
      const result = await fetchGithubPullRequestChecks("token", "acme", "widget", basePull.head.sha);
      expect(result.checks.map((check) => check.name)).toEqual(["test-1", "test-2", "test-3", "test-4", "test-5"]);
      expect(result.truncated).toBe(count > 5);
    });

    it("counts overlapping results once and treats the shifted list as incomplete", async () => {
      mockPages([1, 1, 2]);
      const result = await fetchGithubPullRequestChecks("token", "acme", "widget", basePull.head.sha);
      expect(result.checks.map((check) => check.name)).toEqual(["test-1", "test-2"]);
      expect(result.truncated).toBe(true);
    });
  });

  it("sends the browser only the check fields it shows", () => {
    const view = pullRequestChecksView({
      headSha: basePull.head.sha,
      truncated: false,
      checks: [
        {
          id: "check:1",
          checkRunId: 1,
          isGithubActions: true,
          name: "typecheck",
          status: "failure",
          description: "failure",
          url: "https://github.com/acme/widget/actions/runs/1/job/1",
          output: { title: "TS failed", summary: "1 error", text: "x".repeat(2_000), annotationsCount: 1 },
        },
        { id: "check:2", name: "lint", status: "failure", description: "failure", url: null, output: { summary: "2 problems" } },
        { id: "status:3", name: "deploy", status: "success", description: "Ready", url: "https://example.com/deploy" },
      ],
    });
    expect(view).toEqual({
      headSha: basePull.head.sha,
      truncated: false,
      checks: [
        { id: "check:1", name: "typecheck", status: "failure", description: "TS failed", url: "https://github.com/acme/widget/actions/runs/1/job/1" },
        { id: "check:2", name: "lint", status: "failure", description: "2 problems", url: null },
        { id: "status:3", name: "deploy", status: "success", description: "Ready", url: "https://example.com/deploy" },
      ],
    });
  });

  it("does not present a permissions failure as an empty checks list", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response({ message: "Forbidden" }, 403))
      .mockResolvedValueOnce(response([])));
    await expect(fetchGithubPullRequestChecks("token", "acme", "widget", basePull.head.sha)).rejects.toMatchObject({ status: 403 });
  });

  it.each([
    ["https://ci.example/build/1", "https://ci.example/build/1"],
    ["http://ci.example/build/1", "http://ci.example/build/1"],
    ["javascript:alert(1)", null],
    ["data:text/html,hello", null],
    ["file:///etc/passwd", null],
    ["//ci.example/build/1", null],
    ["not a URL", null],
    [null, null],
  ])("only exposes HTTP(S) check links for %s", async (url, expected) => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response({ check_runs: [
        { id: 1, name: "test", status: "completed", conclusion: "success", html_url: url },
      ] }))
      .mockResolvedValueOnce(response([
        { id: 2, context: "deploy", state: "success", description: "Ready", target_url: url },
      ])));

    const result = await fetchGithubPullRequestChecks("token", "acme", "widget", basePull.head.sha);
    expect(result.checks.map((check) => check.url)).toEqual([expected, expected]);
  });

  it("preserves bounded check run output, detects Actions jobs, fetches annotations, and tails logs", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response({ check_runs: [
        {
          id: 99,
          name: "typecheck",
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/acme/widget/actions/runs/1/job/99",
          app: { slug: "github-actions" },
          output: { title: "TS failed", summary: "1 error", text: "x".repeat(3_000), annotations_count: 1 },
        },
        {
          id: 100,
          name: "vercel",
          status: "completed",
          conclusion: "failure",
          html_url: "https://vercel.com/deploy/100",
          app: { slug: "vercel" },
        },
      ] }))
      .mockResolvedValueOnce(response([])));

    const checks = await fetchGithubPullRequestChecks("token", "acme", "widget", basePull.head.sha);
    expect(checks.checks[0]).toMatchObject({
      checkRunId: 99,
      isGithubActions: true,
      output: { title: "TS failed", summary: "1 error", annotationsCount: 1 },
    });
    expect(checks.checks[0]?.output?.text?.length).toBeLessThanOrEqual(2_000);
    expect(checks.checks[1]?.isGithubActions).toBeUndefined();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response([
      {
        path: "src/app.ts",
        start_line: 10,
        end_line: 12,
        annotation_level: "failure",
        message: "Cannot find name foo",
        title: "TS2304",
      },
    ])));
    const annotations = await github((api, token) => api.checkRunAnnotations(token, "acme", "widget", 99));
    expect(annotations).toEqual([{
      path: "src/app.ts",
      startLine: 10,
      endLine: 12,
      level: "failure",
      message: "Cannot find name foo",
      title: "TS2304",
    }]);

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("line-1\nline-2\n", { status: 200 })));
    const logs = await github((api, token) => api.checkRunLogs(token, "acme", "widget", 99));
    expect(logs).toBe("line-1\nline-2\n");
  });
});

describe("openPullRequestsIntoBranch", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("follows every page of open pull requests into the branch", async () => {
    const next = "https://api.github.com/repos/acme/widget/pulls?state=open&base=main&per_page=100&page=2";
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response([{ number: 1 }], 200, { Link: `<${next}>; rel="next"` }))
      .mockResolvedValueOnce(response([{ number: 101 }])));
    await expect(github((api, token) => api.openPullRequestsIntoBranch(token, "acme", "widget", "main"))).resolves.toEqual([1, 101]);
  });
});

describe("repository and branch listings", () => {
  afterEach(() => vi.unstubAllGlobals());

  const branchPage = (page: number) => [{ name: `branch-${page}`, commit: { sha: "a".repeat(40) }, protected: false }];
  const link = (page: number, rel: string) =>
    `<https://api.github.com/repositories/1/branches?per_page=100&page=${page}>; rel="${rel}"`;
  const requestedPage = (input: RequestInfo | URL) =>
    Number(new URL(input instanceof Request ? input.url : String(input)).searchParams.get("page") ?? 1);

  it("loads the remaining pages at once and keeps their order", async () => {
    let inFlight = 0;
    let mostInFlight = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const page = requestedPage(input);
      mostInFlight = Math.max(mostInFlight, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, (6 - page) * 5));
      inFlight -= 1;
      return response(branchPage(page), 200, page === 1 ? { link: `${link(2, "next")}, ${link(5, "last")}` } : {});
    }));

    const branches = await github((api, token) => api.branches(token, "acme", "widget"));

    expect(branches.map(({ name }) => name)).toEqual([1, 2, 3, 4, 5].map((page) => `branch-${page}`));
    expect(mostInFlight).toBe(4);
  });

  it("rejects a listing over the item limit without loading it", async () => {
    const fetch = vi.fn(async () => response(branchPage(1), 200, { link: `${link(2, "next")}, ${link(6, "last")}` }));
    vi.stubGlobal("fetch", fetch);

    await expect(github((api, token) => api.branches(token, "acme", "widget"))).rejects.toThrow("more than 500 items");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("openPullRequests", () => {
  afterEach(() => vi.unstubAllGlobals());

  const openPullRequests = () => github((api, token) => api.openPullRequests(token, "acme", "widget"));

  it("reads open pull requests, the other totals and the latest number in one request", async () => {
    const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => response({ data: { repository: {
      open: { totalCount: 130, nodes: [{
        databaseId: 70, number: 7, title: "Retry", state: "OPEN", isDraft: true, url: "https://github.com/acme/widget/pull/7",
        updatedAt: "2026-01-02T00:00:00Z", mergedAt: null, headRefName: "retry", baseRefName: "main", author: null,
      }] },
      merged: { totalCount: 265 },
      closed: { totalCount: 2 },
      latest: { nodes: [{ number: 9 }] },
    } } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(openPullRequests()).resolves.toEqual({
      pulls: [{
        id: 70, number: 7, title: "Retry", state: "open", htmlUrl: "https://github.com/acme/widget/pull/7", user: "unknown",
        updatedAt: "2026-01-02T00:00:00Z", draft: true, headRef: "retry", baseRef: "main",
      }],
      totals: { open: 130, merged: 265, closed: 2 },
      latestNumber: 9,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails when GitHub hides the repository", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ data: { repository: null }, errors: [{ message: "Could not resolve to a Repository" }] })));
    await expect(openPullRequests()).rejects.toMatchObject({ status: 404, message: "Could not resolve to a Repository" });
  });
});

describe("repositories via GraphQL", () => {
  afterEach(() => vi.unstubAllGlobals());

  const graphqlPage = (
    nodes: Array<{
      databaseId: number | null;
      name: string;
      isPrivate: boolean;
      owner: { login: string };
      defaultBranchRef: { name: string } | null;
    } | null>,
    endCursor: string | null,
  ) =>
    response({
      data: {
        viewer: {
          repositories: {
            nodes,
            pageInfo: { hasNextPage: endCursor !== null, endCursor },
          },
        },
      },
    });

  it("maps GraphQL viewer repositories across cursor pages with exact affiliations and ordering", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(graphqlPage([
        {
          databaseId: 101,
          name: "Widget",
          isPrivate: true,
          owner: { login: "Acme" },
          defaultBranchRef: { name: "main" },
        },
        null,
        {
          databaseId: null,
          name: "Skipped",
          isPrivate: false,
          owner: { login: "Acme" },
          defaultBranchRef: { name: "main" },
        },
      ], "cursor-1"))
      .mockResolvedValueOnce(graphqlPage([
        {
          databaseId: 202,
          name: "empty-repo",
          isPrivate: false,
          owner: { login: "octocat" },
          defaultBranchRef: null,
        },
      ], null));
    vi.stubGlobal("fetch", fetchMock);

    const repositories = await github((api, token) => api.repositories(token));

    expect(repositories).toEqual([
      {
        id: 101,
        name: "Widget",
        fullName: "acme/widget",
        owner: "Acme",
        private: true,
        defaultBranch: "main",
      },
      {
        id: 202,
        name: "empty-repo",
        fullName: "octocat/empty-repo",
        owner: "octocat",
        private: false,
        defaultBranch: "",
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://api.github.com/graphql");
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { query: string; variables: { cursor: string | null } };
    expect(firstBody.variables).toEqual({ cursor: null });
    expect(firstBody.query).toContain("affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]");
    expect(firstBody.query).toContain("ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]");
    expect(firstBody.query).toContain("orderBy: { field: UPDATED_AT, direction: DESC }");
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as { variables: { cursor: string | null } };
    expect(secondBody.variables).toEqual({ cursor: "cursor-1" });
  });

  it("reports the repository limit instead of returning an incomplete fifth page", async () => {
    let page = 0;
    const fetchMock = vi.fn(async () => {
      page += 1;
      return graphqlPage([
        {
          databaseId: page,
          name: `repo-${page}`,
          isPrivate: false,
          owner: { login: "acme" },
          defaultBranchRef: { name: "main" },
        },
      ], `cursor-${page}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(github((api, token) => api.repositories(token))).rejects.toMatchObject({
      _tag: "GithubRequestError",
      message: expect.stringContaining("500"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("rejects a partial repository list with a stalled cursor", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => graphqlPage([], "same-cursor")));
    await expect(github((api, token) => api.repositories(token))).rejects.toMatchObject({
      _tag: "GithubRequestError",
      message: expect.stringContaining("incomplete"),
    });
  });

  it("fails with GithubApiError when GraphQL returns errors without viewer data", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({
      data: null,
      errors: [{ message: "API rate limit exceeded" }],
    })));

    await expect(github((api, token) => api.repositories(token))).rejects.toMatchObject({
      _tag: "GithubApiError",
      status: 502,
      message: "API rate limit exceeded",
    });
  });
});

describe("single branch lookup", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("encodes slash and special characters in branch names", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => response({
      name: "feat/foo/bar#1",
      commit: { sha: "d".repeat(40) },
      protected: true,
    }));
    vi.stubGlobal("fetch", fetchMock);

    const branch = await github((api, token) => api.branch(token, "acme", "widget", "feat/foo/bar#1"));

    expect(branch).toEqual({ name: "feat/foo/bar#1", sha: "d".repeat(40), protected: true });
    const firstArg = fetchMock.mock.calls[0]?.[0];
    const requestedUrl = typeof firstArg === "string" ? firstArg : firstArg instanceof URL ? firstArg.href : firstArg?.url;
    expect(requestedUrl).toBe("https://api.github.com/repos/acme/widget/branches/feat%2Ffoo%2Fbar%231");
  });

  it("returns undefined on 404 without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ message: "Branch not found" }, 404)));

    await expect(github((api, token) => api.branch(token, "acme", "widget", "feat/deleted"))).resolves.toBeUndefined();
  });

  it("propagates non-404 GitHub API errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ message: "Forbidden" }, 403)));

    await expect(github((api, token) => api.branch(token, "acme", "widget", "main"))).rejects.toMatchObject({
      _tag: "GithubApiError",
      status: 403,
    });
  });
});
