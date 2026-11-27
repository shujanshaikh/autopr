import { ChatGPTHandler } from "@autopr/chatgpt/server";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { beforeEach } from "vite-plus/test";

import { codexAgentGrants, CodexConnectionError, createCodexResponsesModel } from "./codex-auth-runtime-server";
import { fakeWorkOSLayer, resetFakeVault, vaultObjectsByName } from "./workos-vault-store.fake";

const expectedContext = {
  userId: "user-1",
  taskId: "autopr-agent" as const,
  contextId: "project-1:thread-1",
};

beforeEach(() => {
  resetFakeVault();
});

describe("Codex agent grants", () => {
  it.effect("atomically consumes and deletes a grant so it cannot be replayed", () => Effect.gen(function* () {
    const grantId = yield* codexAgentGrants.create({ ...expectedContext, sessionCookieHeader: "session=secret" });

    const grant = yield* codexAgentGrants.take(grantId, expectedContext);
    assert.strictEqual(grant.sessionCookieHeader, "session=secret");
    assert.strictEqual(vaultObjectsByName.size, 0);
    const replay = yield* Effect.flip(codexAgentGrants.take(grantId, expectedContext));
    assert.strictEqual(replay instanceof CodexConnectionError && replay.status, 401);
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("rejects a grant outside its bound user, task, and run context", () => Effect.gen(function* () {
    const grantId = yield* codexAgentGrants.create({ ...expectedContext, sessionCookieHeader: "session=secret" });

    const rejected = yield* Effect.flip(codexAgentGrants.take(grantId, { ...expectedContext, contextId: "project-2:thread-9" }));
    assert.instanceOf(rejected, CodexConnectionError);
    assert.strictEqual(vaultObjectsByName.size, 0);
  }).pipe(Effect.provide(fakeWorkOSLayer)));
});

describe("createCodexResponsesModel", () => {
  it.effect("redeems the grant once and sends every request through the session's handler", () => {
    const handled: Array<Request> = [];
    const handler = Layer.succeed(ChatGPTHandler, ChatGPTHandler.of({
      handle: (request) => Effect.sync(() => {
        handled.push(request);
        return Response.json({ error: "stop" }, { status: 500 });
      }),
      getSession: () => Effect.succeed({ status: "unauthenticated" }),
      getModels: () => Effect.succeedNone,
    }));

    return Effect.gen(function* () {
      const grantId = yield* codexAgentGrants.create({ ...expectedContext, sessionCookieHeader: "lwc_session=signed-session" });
      const model = yield* createCodexResponsesModel({
        modelId: "gpt-test",
        reasoningEffort: "high",
        credentialsGrantId: grantId,
        credentialsGrantContext: expectedContext,
      });
      assert.strictEqual(vaultObjectsByName.size, 1);

      const call = Effect.promise(() => Promise.resolve(model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      })).catch(() => undefined));
      yield* Effect.all([call, call], { concurrency: "unbounded" });

      assert.strictEqual(vaultObjectsByName.size, 0);
      assert.strictEqual(handled.length, 2);
      for (const request of handled) {
        assert.strictEqual(request.headers.get("cookie"), "lwc_session=signed-session");
        assert.strictEqual(new URL(request.url).pathname, "/api/chatgpt/responses");
        assert.strictEqual(request.headers.get("x-login-with-chatgpt-reasoning-effort"), "high");
      }
      assert.isTrue(Option.isNone(yield* Effect.option(codexAgentGrants.take(grantId, expectedContext))));
    }).pipe(Effect.provide(Layer.merge(handler, fakeWorkOSLayer)));
  });
});
