import { describe, expect, it } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { listByThread } from "./messages";

describe("listByThread", () => {
  it("sends clients only the message fields they render", async () => {
    const { db } = fakeDb({
      projects: [{ projectId: "project-1", authorId: "owner" }],
      threads: [{ threadId: "thread-1", projectId: "project-1", authorId: "owner" }],
      messages: [{
        threadId: "thread-1",
        projectId: "project-1",
        authorId: "owner",
        messageId: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Done." }],
        partsR2Key: "parts/assistant-1.json",
        partsBlobContentType: "application/json",
        partsBlobSizeBytes: 40_000,
        partsBlobSha256: "f".repeat(64),
        agentPersistenceTokenHash: "e".repeat(64),
        metadata: { usage: { inputTokens: 1 } },
        createdAt: 1,
        updatedAt: 2,
      }],
    });
    const rows = await handlerOf(listByThread)({ db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } }, { threadId: "thread-1" });

    expect(rows).toEqual([{
      messageId: "assistant-1",
      role: "assistant",
      parts: [{ type: "text", text: "Done." }],
      partsR2Key: "parts/assistant-1.json",
      partsBlobContentType: "application/json",
      partsBlobSizeBytes: 40_000,
      partsBlobSha256: "f".repeat(64),
      metadata: { usage: { inputTokens: 1 } },
      createdAt: 1,
      updatedAt: 2,
    }]);
  });
});
