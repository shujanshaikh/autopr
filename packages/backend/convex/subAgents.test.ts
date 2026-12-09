import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { get, saveFromAgentInternal } from "./subAgents";

const save = handlerOf(saveFromAgentInternal);
const read = handlerOf(get);

async function context(subject = "owner") {
  const tokenHash = await Effect.runPromise(hashAgentPersistenceToken("grant"));
  const { db, rows } = fakeDb({
    projects: [{ projectId: "p1", authorId: "owner" }],
    threads: [{ threadId: "t1", projectId: "p1", authorId: "owner" }],
    messages: [{ threadId: "t1", projectId: "p1", authorId: "owner", messageId: "a1", role: "assistant", parts: [], agentPersistenceTokenHash: tokenHash }],
  });
  return { ctx: { db, auth: { getUserIdentity: async () => ({ subject }) } }, rows, tokenHash };
}

const transcript = (status: "running" | "completed", text: string) => ({
  threadId: "t1",
  assistantMessageId: "a1",
  runId: "run-1",
  toolCallId: "call-1",
  description: "Find the handler",
  status,
  parts: [{ type: "text", text, state: "done" }],
  omittedParts: 0,
});

describe("sub-agent transcripts", () => {
  it("keeps one transcript per tool call that the thread's owner can read", async () => {
    const { ctx, rows, tokenHash } = await context();
    await save(ctx as never, { ...transcript("running", "Looking"), tokenHash });
    await save(ctx as never, { ...transcript("completed", "Found it"), tokenHash });
    await save(ctx as never, { ...transcript("running", "Late progress save"), tokenHash });

    expect(rows("subAgents")).toHaveLength(1);
    expect(await read(ctx as never, { threadId: "t1", toolCallId: "call-1" })).toMatchObject({
      description: "Find the handler",
      status: "completed",
      parts: [{ type: "text", text: "Found it" }],
    });
    expect(await read((await context("stranger")).ctx as never, { threadId: "t1", toolCallId: "call-1" })).toBeNull();
  });

  it("refuses a save without the turn's grant", async () => {
    const { ctx, rows } = await context();
    await expect(save(ctx as never, { ...transcript("running", "Looking"), tokenHash: "wrong" })).rejects.toThrow();
    expect(rows("subAgents")).toHaveLength(0);
  });
});
