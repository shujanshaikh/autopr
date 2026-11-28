import { generateKeyPairSync } from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect, vi } from "vite-plus/test";

import { GithubApi } from "./github-api";
import { GithubApp } from "./github-oauth-server";

const urlOf = (input: RequestInfo | URL | undefined) => input instanceof Request ? input.url : input?.toString();

function githubLayer(fetchMock: typeof fetch) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return Layer.mergeAll(GithubApp.layer, GithubApi.layer).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchMock)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
      GITHUB_APP_ID: "123456",
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    }))),
  );
}

describe("Autopr GitHub App installation access", () => {
  it.effect("accepts GitHub's PKCS#1 key and returns install or configure actions", () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = urlOf(input) ?? "";
      const authorization = new Headers(init?.headers).get("Authorization");
      expect(authorization).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/);

      if (url === "https://api.github.com/app") return Response.json({ slug: "autopr-dev" });
      if (url === "https://api.github.com/repos/acme/authorized/installation") {
        return Response.json({
          html_url: "https://github.com/organizations/acme/settings/installations/42",
          permissions: { contents: "write" },
        });
      }
      if (url === "https://api.github.com/repos/acme/read-only/installation") {
        return Response.json({
          html_url: "https://github.com/organizations/acme/settings/installations/42",
          permissions: { contents: "read" },
        });
      }
      if (url.includes("/repos/") && url.endsWith("/installation")) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (url === "https://api.github.com/orgs/acme/installation") {
        return Response.json({ html_url: "https://github.com/organizations/acme/settings/installations/42" });
      }
      if (url.endsWith("/installation")) return Response.json({ message: "Not Found" }, { status: 404 });
      throw new Error(`Unexpected GitHub request: ${url}`);
    });

    return Effect.gen(function* () {
      const app = yield* GithubApp;
      assert.deepStrictEqual(yield* app.installationStatus("acme", "widget"), {
        installed: false,
        action: "configure",
        installUrl: "https://github.com/organizations/acme/settings/installations/42",
      });
      assert.deepStrictEqual(yield* app.installationStatus("octocat", "hello-world"), {
        installed: false,
        action: "install",
        installUrl: "https://github.com/apps/autopr-dev/installations/new",
      });
      assert.deepStrictEqual(yield* app.installationStatus("acme", "read-only"), {
        installed: false,
        action: "configure",
        installUrl: "https://github.com/organizations/acme/settings/installations/42",
      });
      assert.deepStrictEqual(yield* app.installationStatus("acme", "authorized"), {
        installed: true,
        action: "installed",
        installUrl: "https://github.com/apps/autopr-dev/installations/new",
      });
      assert.strictEqual(fetchMock.mock.calls.filter(([url]) => urlOf(url) === "https://api.github.com/app").length, 1);
    }).pipe(Effect.provide(githubLayer(fetchMock)));
  });

  it.effect("requires the connected user to retain push permission", () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ permission: "write" }))
      .mockResolvedValueOnce(Response.json({ permission: "read" }));

    return Effect.gen(function* () {
      const github = yield* GithubApi;
      const token = Redacted.make("oauth-token");
      yield* github.requireWriteAccess(token, "acme", "widget", "octocat");
      const denied = yield* Effect.flip(github.requireWriteAccess(token, "acme", "widget", "octocat"));
      assert.include(denied.message, "cannot push");
      assert.strictEqual(urlOf(fetchMock.mock.calls[0]?.[0]), "https://api.github.com/repos/acme/widget/collaborators/octocat/permission");
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
    }).pipe(Effect.provide(githubLayer(fetchMock)));
  });

  it.effect("requests only pull request read permission for commit lookup", () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: 42 }))
      .mockResolvedValueOnce(Response.json({ token: "pr-read-token" }));
    return Effect.gen(function* () {
      const token = yield* GithubApp.use((app) => app.pullRequestReadToken("acme/widget"));
      expect(Redacted.value(token)).toBe("pr-read-token");
      const body = yield* Effect.promise(() => new Response(fetchMock.mock.calls[1]?.[1]?.body).json());
      expect(body).toEqual({
        repositories: ["widget"], permissions: { pull_requests: "read" },
      });
    }).pipe(Effect.provide(githubLayer(fetchMock)));
  });
});
