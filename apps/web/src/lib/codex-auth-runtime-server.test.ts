import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@workos-inc/node", async () => (await import("./workos-vault-store.fake")).workOSModule);

import {
  chatGPTAuth,
  CodexConnectionError,
  createCodexAgentGrant,
  createCodexResponsesModel,
  resolveCodexAgentGrant,
} from "./codex-auth-runtime-server";
import { resetFakeVault, vaultObjectsByName } from "./workos-vault-store.fake";

const expectedContext = {
  userId: "user-1",
  taskId: "autopr-agent" as const,
  contextId: "project-1:thread-1",
};

beforeEach(() => {
  resetFakeVault();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Codex agent grants", () => {
  it("atomically consumes and deletes a grant so it cannot be replayed", async () => {
    const grantId = await createCodexAgentGrant({
      ...expectedContext,
      sessionCookieHeader: "session=secret",
    });

    await expect(resolveCodexAgentGrant(grantId, expectedContext)).resolves.toMatchObject({
      sessionCookieHeader: "session=secret",
    });
    expect(vaultObjectsByName.size).toBe(0);
    await expect(resolveCodexAgentGrant(grantId, expectedContext)).rejects.toMatchObject({
      status: 401,
    });
  });

  it("rejects a grant outside its bound user, task, and run context", async () => {
    const grantId = await createCodexAgentGrant({
      ...expectedContext,
      sessionCookieHeader: "session=secret",
    });

    await expect(resolveCodexAgentGrant(grantId, {
      ...expectedContext,
      contextId: "project-2:thread-9",
    })).rejects.toBeInstanceOf(CodexConnectionError);
    expect(vaultObjectsByName.size).toBe(0);
  });
});

describe("createCodexResponsesModel", () => {
  it("redeems the grant once and sends every request through the session's handler proxy", async () => {
    const proxied: Array<{ url: string; headers: Headers }> = [];
    const sessionFetch = vi.fn(async (url: string, init?: RequestInit) => {
      proxied.push({ url, headers: new Headers(init?.headers) });
      return Response.json({ error: "stop" }, { status: 500 });
    });
    const proxyFetch = vi.spyOn(chatGPTAuth, "proxyFetch").mockReturnValue(sessionFetch as unknown as typeof fetch);
    const grantId = await createCodexAgentGrant({
      ...expectedContext,
      sessionCookieHeader: "lwc_session=signed-session",
    });

    const model = await createCodexResponsesModel({
      modelId: "gpt-test",
      reasoningEffort: "high",
      credentialsGrantId: grantId,
      credentialsGrantContext: expectedContext,
    });
    expect(vaultObjectsByName.size).toBe(1);

    const call = () => Promise.resolve(model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })).catch(() => undefined);
    await Promise.all([call(), call()]);

    expect(vaultObjectsByName.size).toBe(0);
    expect(proxyFetch).toHaveBeenCalledTimes(1);
    expect(proxyFetch.mock.calls[0]?.[0].headers.get("cookie")).toBe("lwc_session=signed-session");
    expect(proxied).toHaveLength(2);
    expect(proxied[0]?.url).toBe("/api/chatgpt/responses");
    expect(proxied[0]?.headers.get("x-login-with-chatgpt-reasoning-effort")).toBe("high");
  });
});
