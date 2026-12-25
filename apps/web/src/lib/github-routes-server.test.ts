import { Effect, Layer, Redacted } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  mutation: vi.fn(),
  installationStatus: vi.fn(),
}));

vi.mock("@workos/authkit-tanstack-react-start", () => ({
  getAuth: async () => ({
    user: { id: "user-1", firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" },
    accessToken: "workos-token",
  }),
}));

vi.mock("convex/nextjs", async (importOriginal) => ({
  ...await importOriginal<typeof import("convex/nextjs")>(),
  fetchMutation: mocks.mutation,
}));

vi.mock("#/lib/github-oauth-server", async (importOriginal) => {
  const original = await importOriginal<typeof import("#/lib/github-oauth-server")>();
  return {
    ...original,
    currentUserGithubToken: Effect.succeed(Redacted.make("gh-user-token")),
    GithubApp: Object.assign(original.GithubApp, {
      layer: Layer.mock(original.GithubApp)({
        installationStatus: (owner: string, repo: string) => Effect.sync(() => mocks.installationStatus(owner, repo)),
      }),
    }),
  };
});

import { PRIVATE_REVALIDATE_CACHE_CONTROL } from "#/lib/api-route-server";
import { Route as RepositoriesRoute } from "#/routes/api/github/repositories";
import { Route as BranchesRoute } from "#/routes/api/github/repositories/$owner/$repo/branches";
import { Route as FromGithubRoute } from "#/routes/api/projects/from-github";

function requestUrl(input: RequestInfo | URL) {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getHandler<T extends { options: { server?: { handlers?: unknown } } }>(route: T, method: "GET" | "POST") {
  const handlers = route.options.server?.handlers as Record<string, ((context: never) => Promise<Response>) | undefined> | undefined;
  const handler = handlers?.[method];
  if (!handler) throw new Error(`Expected ${method} handler.`);
  return handler;
}

beforeAll(() => vi.stubEnv("VITE_CONVEX_URL", "https://autopr-test.convex.cloud"));
afterAll(() => vi.unstubAllEnvs());
afterEach(() => {
  vi.unstubAllGlobals();
  mocks.mutation.mockReset();
  mocks.installationStatus.mockReset().mockReturnValue({ installed: true });
});

describe("GitHub listing API route caching", () => {
  it("sets Cache-Control and weak ETag on /api/github/repositories and answers 304 on match", async () => {
    const graphqlPayload = {
      data: {
        viewer: {
          repositories: {
            nodes: [
              {
                databaseId: 42,
                name: "autopr",
                isPrivate: false,
                owner: { login: "acme" },
                defaultBranchRef: { name: "main" },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(graphqlPayload)));

    const get = getHandler(RepositoriesRoute, "GET");
    const first = await get({ request: new Request("https://autopr.test/api/github/repositories") } as never);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe(PRIVATE_REVALIDATE_CACHE_CONTROL);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(await first.json()).toEqual({
      repositories: [
        { id: 42, name: "autopr", fullName: "acme/autopr", owner: "acme", private: false, defaultBranch: "main" },
      ],
    });

    const cached = await get({
      request: new Request("https://autopr.test/api/github/repositories", {
        headers: { "if-none-match": etag! },
      }),
    } as never);
    expect(cached.status).toBe(304);
    expect(cached.headers.get("cache-control")).toBe(PRIVATE_REVALIDATE_CACHE_CONTROL);
    expect(cached.headers.get("etag")).toBe(etag);
    expect(await cached.text()).toBe("");
  });

  it("sets Cache-Control and weak ETag on /api/github/repositories/:owner/:repo/branches and answers 304 on match", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse([
      { name: "main", commit: { sha: "a".repeat(40) }, protected: true },
      { name: "feat/foo", commit: { sha: "b".repeat(40) }, protected: false },
    ])));

    const get = getHandler(BranchesRoute, "GET");
    const params = { owner: "acme", repo: "autopr" };
    const first = await get({
      request: new Request("https://autopr.test/api/github/repositories/acme/autopr/branches"),
      params,
    } as never);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe(PRIVATE_REVALIDATE_CACHE_CONTROL);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(await first.json()).toEqual({
      branches: [
        { name: "main", sha: "a".repeat(40), protected: true },
        { name: "feat/foo", sha: "b".repeat(40), protected: false },
      ],
    });

    const cached = await get({
      request: new Request("https://autopr.test/api/github/repositories/acme/autopr/branches", {
        headers: { "if-none-match": etag! },
      }),
      params,
    } as never);
    expect(cached.status).toBe(304);
    expect(cached.headers.get("etag")).toBe(etag);
    expect(await cached.text()).toBe("");
  });
});

describe("POST /api/projects/from-github", () => {
  const repositoryPayload = {
    id: 7,
    fullName: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
  };

  const githubRepoBody = {
    id: 7,
    name: "widget",
    full_name: "acme/widget",
    private: true,
    html_url: "https://github.com/acme/widget",
    clone_url: "https://github.com/acme/widget.git",
    default_branch: "main",
    owner: { login: "acme" },
  };

  it("verifies a single slash branch via GET /repos/:owner/:repo/branches/:branch instead of listing all branches", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = requestUrl(input);
      if (url === "https://api.github.com/repos/acme/widget") return jsonResponse(githubRepoBody);
      if (url === "https://api.github.com/repos/acme/widget/branches/feat%2Ffoo") {
        return jsonResponse({ name: "feat/foo", commit: { sha: "c".repeat(40) }, protected: false });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    mocks.mutation.mockResolvedValue({ projectId: "project-7" });

    const post = getHandler(FromGithubRoute, "POST");
    const response = await post({
      request: new Request("https://autopr.test/api/projects/from-github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repository: repositoryPayload, branch: "feat/foo" }),
      }),
    } as never);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projectId: "project-7" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.installationStatus).toHaveBeenCalledWith("acme", "widget");

    mocks.mutation.mockClear();
    mocks.installationStatus.mockReturnValue({ installed: false });
    const uninstalled = await post({
      request: new Request("https://autopr.test/api/projects/from-github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repository: repositoryPayload, branch: "feat/foo" }),
      }),
    } as never);
    expect(uninstalled.status).toBe(401);
    expect(mocks.mutation).not.toHaveBeenCalled();
  });

  it("returns 404 BRANCH_NOT_FOUND when the single-branch lookup answers 404", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input) => {
      const url = requestUrl(input);
      if (url === "https://api.github.com/repos/acme/widget") return jsonResponse(githubRepoBody);
      if (url === "https://api.github.com/repos/acme/widget/branches/feat%2Fmissing") {
        return jsonResponse({ message: "Branch not found" }, 404);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const post = getHandler(FromGithubRoute, "POST");
    const response = await post({
      request: new Request("https://autopr.test/api/projects/from-github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repository: repositoryPayload, branch: "feat/missing" }),
      }),
    } as never);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      code: "BRANCH_NOT_FOUND",
      error: "That branch no longer exists on GitHub.",
    });
    expect(mocks.mutation).not.toHaveBeenCalled();
  });

  it("returns 400 REPOSITORY_MISMATCH before branch errors when repository IDs differ", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input) => {
      const url = requestUrl(input);
      if (url === "https://api.github.com/repos/acme/widget") return jsonResponse({ ...githubRepoBody, id: 999 });
      if (url === "https://api.github.com/repos/acme/widget/branches/feat%2Fmissing") {
        return jsonResponse({ message: "Branch not found" }, 404);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const post = getHandler(FromGithubRoute, "POST");
    const response = await post({
      request: new Request("https://autopr.test/api/projects/from-github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repository: repositoryPayload, branch: "feat/missing" }),
      }),
    } as never);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      code: "REPOSITORY_MISMATCH",
      error: "GitHub repository mismatch. Refresh and try again.",
    });
  });
});
