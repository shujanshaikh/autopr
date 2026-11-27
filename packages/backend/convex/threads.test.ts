import { describe, expect, it } from "vite-plus/test";

import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { markAgentSessionTurnStartedInternal, markRunStarted } from "./threads";

const markTaskStarted = handlerOf(markRunStarted);
const markSessionStarted = handlerOf(markAgentSessionTurnStartedInternal);

async function context() {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner", sandboxStatus: "ready", sandboxRuntimeStatus: "stopped" }],
    threads: [{
      threadId: "thread-1", projectId: "project-1", authorId: "owner",
      agentSessionPersistenceTokenHashes: [await hashAgentPersistenceToken("token")],
    }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  return { ctx, project: () => rows("projects")[0]! };
}

describe("agent run start", () => {
  it("marks a sleeping project sandbox as started when a task turn starts", async () => {
    const { ctx, project } = await context();
    await markTaskStarted(ctx, { threadId: "thread-1", runId: "run-1" });
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "started" });
  });

  it("marks a sleeping project sandbox as started when a session turn starts", async () => {
    const { ctx, project } = await context();
    await markSessionStarted(ctx, { threadId: "thread-1", tokenHash: await hashAgentPersistenceToken("token"), runId: "run-1" });
    expect(project()).toMatchObject({ sandboxRuntimeStatus: "started" });
  });
});
