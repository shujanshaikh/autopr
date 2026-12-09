import { describe, expect, it } from "vite-plus/test";

import { markRunFinishedFromAgentInternal } from "../threads";
import { AGENT_PERSISTENCE_GRANT_INVALID, hashAgentPersistenceToken, requireAgentPersistenceGrant } from "./agentPersistence";
import { fakeDb, handlerOf } from "./fakeDb.test-helper";

type GrantCtx = Parameters<typeof requireAgentPersistenceGrant>[0];

async function worker(assistant: Record<string, unknown> = {}) {
  const tokenHash = await hashAgentPersistenceToken("token");
  const thread = (threadId: string) => ({
    threadId, projectId: "project-1", authorId: "owner", isLive: true, currentRunId: "run-1",
  });
  const { db, rows } = fakeDb({
    threads: [thread("thread-1"), thread("thread-2")],
    messages: [{
      messageId: "assistant-1", threadId: "thread-1", projectId: "project-1", authorId: "owner",
      role: "assistant", agentPersistenceTokenHash: tokenHash, ...assistant,
    }],
  });
  return { ctx: { db } as unknown as GrantCtx, rows, grant: { threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash } };
}

describe("a worker's token", () => {
  const invalid = { data: { code: AGENT_PERSISTENCE_GRANT_INVALID } };

  it("opens the thread and reply it was issued for", async () => {
    const { ctx, grant } = await worker();
    expect(await requireAgentPersistenceGrant(ctx, grant)).toMatchObject({
      thread: { threadId: "thread-1" }, assistant: { messageId: "assistant-1" },
    });
  });

  it("does not open another thread in the same project", async () => {
    const { ctx, rows, grant } = await worker();
    const before = structuredClone(rows("threads"));
    await expect(handlerOf(markRunFinishedFromAgentInternal)(ctx, { ...grant, threadId: "thread-2", runId: "run-1" }))
      .rejects.toMatchObject(invalid);
    expect(rows("threads")).toEqual(before);
  });

  it("is refused when it is not the reply's token or names no reply", async () => {
    const { ctx, grant } = await worker();
    await expect(requireAgentPersistenceGrant(ctx, { ...grant, tokenHash: "forged" })).rejects.toMatchObject(invalid);
    await expect(requireAgentPersistenceGrant(ctx, { ...grant, assistantMessageId: "missing" })).rejects.toMatchObject(invalid);
  });

  it.each([
    ["a user's message", { role: "user" }],
    ["another author's reply", { authorId: "someone-else" }],
    ["another project's reply", { projectId: "project-2" }],
  ])("is refused on %s", async (_, assistant) => {
    const { ctx, grant } = await worker(assistant);
    await expect(requireAgentPersistenceGrant(ctx, grant)).rejects.toMatchObject(invalid);
  });
});
