import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { Sandboxes, type SandboxHandle, type SdkSandboxHandle } from "@autopr/agent/sandbox";
import { assert, describe, it } from "@effect/vitest";
import { Clock, Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { beforeEach } from "vite-plus/test";

import { GithubApi } from "./github-api";
import { completeGithubAppUserAuthorization, GithubAppUserOAuth, startGithubAppUserAuthorization } from "./github-app-user-server";
import { githubTurnContext, holdGithubLogin, signInSandboxToGithub } from "./sandbox-github-signin-server";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

beforeEach(() => {
  resetFakeVault();
});

const user = { id: "user-1", firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" };

function harness() {
  const written: Record<string, string> = {};
  const commands: string[] = [];
  const sdk = {
    run: async (command: string) => {
      commands.push(command);
      return { exitCode: 0, stdout: "", stderr: "", output: "", timedOut: false };
    },
    files: { write: async (files: Record<string, string>) => void Object.assign(written, files) },
  } as unknown as SdkSandboxHandle;
  const layer = Layer.mergeAll(
    fakeWorkOSLayer,
    Layer.mock(Sandboxes)({ connect: () => Effect.succeed({ sandbox: { id: "sandbox-1" } as SandboxHandle, sdk }) }),
    Layer.succeed(GithubAppUserOAuth, GithubAppUserOAuth.of({
      authorizeUrl: (state) => Effect.succeed(`https://github.com/login/oauth/authorize?state=${state}`),
      exchangeCode: () => Effect.map(Clock.currentTimeMillis, (now) => ({
        accessToken: "ghu_ada",
        accessTokenExpiresAt: now + 8 * 60 * 60 * 1000,
        refreshToken: "ghr_ada",
        refreshTokenExpiresAt: now + 4_000 * 60 * 60 * 1000,
      })),
      refresh: () => Effect.die("unexpected refresh"),
      revoke: () => Effect.void,
    })),
    Layer.mock(GithubApi)({ userIdentity: () => Effect.succeed({ username: "ada", name: "Ada Lovelace", email: "ada@users.noreply.github.com" }) }),
  );
  const tokenFile = () => Object.entries(written).find(([path]) => path.endsWith("/token"))?.[1];
  const signIn = signInSandboxToGithub({ sandboxId: "sandbox-1", holder: "run-1", userId: user.id });
  return { layer, tokenFile, commands, signIn };
}

describe("signing a thread machine in to GitHub", () => {
  it.effect("signs the machine in as the user's connected GitHub account", () => {
    const { layer, tokenFile, signIn } = harness();
    return Effect.gen(function* () {
      const url = yield* startGithubAppUserAuthorization(user.id, "https://autopr.app/cb", "https://autopr.app/dashboard");
      yield* completeGithubAppUserAuthorization(user, { code: "code", state: new URL(url).searchParams.get("state")!, redirectUri: "https://autopr.app/cb" });

      assert.strictEqual(yield* signIn, "ada");
      assert.strictEqual(tokenFile(), "ghu_ada");
      assert.include(githubTurnContext("ada"), "signed in as @ada");
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes nothing when the user has not connected GitHub, and tells the agent why", () => {
    const { layer, tokenFile, commands, signIn } = harness();
    return Effect.gen(function* () {
      assert.isUndefined(yield* signIn);
      assert.isUndefined(tokenFile());
      assert.deepStrictEqual(commands, []);
      assert.include(githubTurnContext(undefined), "connect GitHub in Settings");
    }).pipe(Effect.provide(layer));
  });
});

describe("holding a machine's GitHub login for a turn", () => {
  it.effect("signs out only after an in-flight sign-in finishes, even when the turn is cancelled", () => Effect.gen(function* () {
    const events: string[] = [];
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const turn = yield* Effect.forkChild(Effect.scoped(holdGithubLogin({
      signIn: Effect.gen(function* () {
        events.push("sign in started");
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(finish);
        events.push("signed in");
        return "ada";
      }),
      signOut: Effect.sync(() => void events.push("signed out")),
      every: "2 minutes",
    })));
    yield* Deferred.await(started);
    const cancelled = yield* Effect.forkChild(Fiber.interrupt(turn));
    for (let tick = 0; tick < 20; tick += 1) yield* Effect.yieldNow;
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(cancelled);
    assert.deepStrictEqual(events, ["sign in started", "signed in", "signed out"]);
  }));

  it.effect("re-syncs the token while the turn runs and stops once it signs out", () => Effect.gen(function* () {
    let signIns = 0;
    const turn = yield* Effect.forkChild(Effect.scoped(Effect.andThen(
      holdGithubLogin({ signIn: Effect.sync(() => (signIns += 1, "ada")), signOut: Effect.void, every: "2 minutes" }),
      Effect.never,
    )));
    yield* TestClock.adjust("5 minutes");
    assert.strictEqual(signIns, 3);
    yield* Fiber.interrupt(turn);
    yield* TestClock.adjust("10 minutes");
    assert.strictEqual(signIns, 3);
  }));
});
