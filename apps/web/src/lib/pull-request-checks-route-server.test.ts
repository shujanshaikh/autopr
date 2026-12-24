import { Effect, Redacted } from "effect";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ mutation: vi.fn() }));

vi.mock("@workos/authkit-tanstack-react-start", () => ({
  getAuth: async () => ({ user: { id: "user-1" }, accessToken: "workos-token" }),
}));

vi.mock("convex/nextjs", async (importOriginal) => ({
  ...await importOriginal<typeof import("convex/nextjs")>(),
  fetchQuery: async () => ({
    projectId: "project-1",
    repoFullName: "acme/widget",
    githubUrl: "https://github.com/acme/widget",
    repoOwner: "acme",
    repoName: "widget",
  }),
  fetchMutation: mocks.mutation,
}));

vi.mock("#/lib/github-oauth-server", async (importOriginal) => ({
  ...await importOriginal<typeof import("#/lib/github-oauth-server")>(),
  currentUserGithubToken: Effect.succeed(Redacted.make("gh-user-token")),
}));

import { Route } from "#/routes/api/project/$projectId/pulls";

const headSha = "a".repeat(40);

const pullBody = (sha = headSha) => ({
  id: 1, number: 7, title: "Change", state: "open", html_url: "https://github.com/acme/widget/pull/7",
  user: { login: "dev" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  body: null, closed_at: null, merged_at: null, head: { ref: "change", sha }, base: { ref: "main" },
  additions: 1, deletions: 0, changed_files: 1, commits: 1, comments: 0, review_comments: 0,
  mergeable: true, mergeable_state: "clean",
});

const checkRuns = (status: "completed" | "in_progress") => ({
  check_runs: [{ id: 11, name: "test", status, conclusion: status === "completed" ? "success" : null, html_url: null }],
});

const finished = async () => Response.json(checkRuns("completed"));
const running = async () => Response.json(checkRuns("in_progress"));
const currentPull = async () => Response.json(pullBody());

const requests: string[] = [];

function stubGithub(github: { runs: () => Promise<Response>; pull: () => Promise<Response> }) {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    const name = pathname.endsWith("/check-runs") ? "runs" : pathname.endsWith("/statuses") ? "statuses" : "pull";
    requests.push(name);
    const answer = name === "statuses" ? Promise.resolve(Response.json([])) : github[name]();
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      answer.then(resolve, reject);
    });
  });
}

function readChecks(extra = "") {
  const handlers = Route.options.server?.handlers;
  if (!handlers || typeof handlers === "function" || typeof handlers.GET !== "function") throw new Error("Expected a GET handler.");
  const url = `https://autopr.test/api/project/project-1/pulls?number=7&view=checks&headSha=${headSha}${extra}`;
  return handlers.GET({ request: new Request(url), params: { projectId: "project-1" } } as never) as Promise<Response>;
}

beforeAll(() => vi.stubEnv("VITE_CONVEX_URL", "https://autopr-test.convex.cloud"));
afterAll(() => vi.unstubAllEnvs());
beforeEach(() => { mocks.mutation.mockResolvedValue(null); });
afterEach(() => {
  vi.unstubAllGlobals();
  mocks.mutation.mockReset();
  requests.length = 0;
});

it("reads the pull request beside its checks and records a finished run", async () => {
  let finishRuns!: () => void;
  const runs = new Promise<Response>((resolve) => { finishRuns = () => resolve(Response.json(checkRuns("completed"))); });
  stubGithub({ runs: () => runs, pull: currentPull });

  const answer = readChecks();
  await vi.waitFor(() => expect([...requests].sort()).toEqual(["pull", "runs", "statuses"]));
  expect(mocks.mutation).not.toHaveBeenCalled();
  finishRuns();

  const response = await answer;
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ headSha, truncated: false, checks: [{ name: "test", status: "success" }] });
  expect(mocks.mutation).toHaveBeenCalledTimes(1);
  expect(mocks.mutation.mock.calls[0]?.[1]).toMatchObject({
    projectId: "project-1", number: 7, checks: { headSha, total: 1, passed: 1, failed: 0, pending: 0 },
  });
});

it("answers pending checks without waiting for the pull request", async () => {
  stubGithub({ runs: running, pull: () => new Promise(() => {}) });
  const response = await readChecks();
  expect(await response.json()).toMatchObject({ checks: [{ status: "pending" }] });
  expect(mocks.mutation).not.toHaveBeenCalled();
});

it("reads the pull request on a pending poll only once the checks have finished", async () => {
  stubGithub({ runs: running, pull: currentPull });
  await readChecks("&pending=true");
  expect(requests).not.toContain("pull");
  expect(mocks.mutation).not.toHaveBeenCalled();

  stubGithub({ runs: finished, pull: currentPull });
  await readChecks("&pending=true");
  expect(requests.at(-1)).toBe("pull");
  expect(mocks.mutation).toHaveBeenCalledTimes(1);
});

it.each(["", "&pending=true"])("records nothing for an outdated head (%s)", async (extra) => {
  stubGithub({ runs: finished, pull: async () => Response.json(pullBody("b".repeat(40))) });
  const response = await readChecks(extra);
  expect(await response.json()).toMatchObject({ headSha, checks: [{ status: "success" }] });
  expect(requests).toContain("pull");
  expect(mocks.mutation).not.toHaveBeenCalled();
});

it("still returns the checks when the pull request cannot be read", async () => {
  let finishRuns!: () => void;
  const runs = new Promise<Response>((resolve) => { finishRuns = () => resolve(Response.json(checkRuns("completed"))); });
  stubGithub({ runs: () => runs, pull: async () => Response.json({ message: "Server Error" }, { status: 500 }) });
  const answer = readChecks();
  await vi.waitFor(() => expect(requests).toContain("pull"));
  finishRuns();
  const response = await answer;
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ checks: [{ status: "success" }] });
  expect(mocks.mutation).not.toHaveBeenCalled();
});

it.each([[404, 404], [409, 409], [500, 502]])("fails when the checks answer %i, without waiting for the pull request", async (status, expected) => {
  stubGithub({ runs: async () => Response.json({ message: "No" }, { status }), pull: () => new Promise(() => {}) });
  const response = await readChecks();
  expect(response.status).toBe(expected);
  expect(await response.json()).toMatchObject({ code: "GITHUB_PULL_REQUEST_UNAVAILABLE" });
  expect(mocks.mutation).not.toHaveBeenCalled();
});
