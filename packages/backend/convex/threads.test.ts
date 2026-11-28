import { describe, expect, it } from "vite-plus/test";

import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { markRunFinished, markRunStarted, markSandboxAwakeFromAgentInternal, markTaskTurnStartedInternal } from "./threads";

const markTaskStarted = handlerOf(markRunStarted);
const markFinished = handlerOf(markRunFinished);
const markAwake = handlerOf(markSandboxAwakeFromAgentInternal);

async function context(threadState: Record<string, unknown> = {}) {
  const tokenHash = await hashAgentPersistenceToken("token");
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner", sandboxStatus: "ready", sandboxRuntimeStatus: "stopped" }],
    threads: [{
      threadId: "thread-1", projectId: "project-1", authorId: "owner",
      agentSessionPersistenceTokenHashes: [tokenHash],
      ...threadState,
    }],
    messages: [{
      messageId: "assistant-1", threadId: "thread-1", projectId: "project-1", authorId: "owner",
      role: "assistant", agentPersistenceTokenHash: tokenHash,
    }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  return { ctx, tokenHash, project: () => rows("projects")[0]!, thread: () => rows("threads")[0]! };
}

describe("persisted sandbox runtime status around agent runs", () => {
  it("consumes the turn reservation and records activity when the worker starts first on a thread machine", async () => {
    const { ctx, tokenHash, thread } = await context({
      sandboxSource: "snapshot",
      sandboxId: "thread-machine-1",
      runReservation: { assistantMessageId: "assistant-1", expiresAt: Date.now() + 60_000 },
    });
    await handlerOf(markTaskTurnStartedInternal)(ctx, {
      threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash, runId: "run-1", sandboxId: "thread-machine-1",
    });
    expect(thread()).toMatchObject({ currentRunId: "run-1", isLive: true, sandboxLastActiveAt: expect.any(Number) });
    expect(thread().runReservation).toBeUndefined();
  });

  it("leaves a sleeping sandbox stopped when a queued run starts and is cancelled before the worker opens it", async () => {
    const { ctx, project } = await context();
    await markTaskStarted(ctx, { threadId: "thread-1", runId: "run-1" });
    await markFinished(ctx, { threadId: "thread-1", runId: "run-1" });
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });

  it("marks the sandbox started once a task worker has opened it", async () => {
    const { ctx, tokenHash, project } = await context();
    await markAwake(ctx, { threadId: "thread-1", tokenHash, assistantMessageId: "assistant-1" });
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "started" });
  });

  it("marks the sandbox started once a session worker has opened it", async () => {
    const { ctx, tokenHash, project } = await context();
    await markAwake(ctx, { threadId: "thread-1", tokenHash });
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "started" });
  });

  it("rejects a worker without a valid grant", async () => {
    const { ctx, project } = await context();
    await expect(markAwake(ctx, { threadId: "thread-1", tokenHash: "wrong" })).rejects.toThrow();
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "stopped" });
  });
});
