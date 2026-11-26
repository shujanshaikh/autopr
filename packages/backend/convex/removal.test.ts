import { describe, expect, it, vi } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { settleAgentSessionTurnInternal } from "./messages";
import { markFailedInternal, markUploadedInternal, markUploadingInternal } from "./recordingArtifacts";
import { removeInternal as removeProject } from "./projects";
import { removeInternal as removeThread } from "./threads";

const owner = { authorId: "author-1", projectId: "project-1" };

function seededContext() {
  const { db, rows } = fakeDb({
    projects: [{ ...owner }],
    threads: [{ ...owner, threadId: "thread-1" }, { ...owner, threadId: "thread-2" }],
    messages: [
      {
        ...owner, threadId: "thread-1", messageId: "user-1", role: "user",
        parts: [{ type: "text", text: "Fix it" }, { type: "file", providerMetadata: { autopr: { r2Key: "image-1" } } }],
      },
      { ...owner, threadId: "thread-1", messageId: "assistant-1", role: "assistant", parts: [], partsR2Key: "parts-1" },
      { ...owner, threadId: "thread-2", messageId: "user-2", role: "user", parts: [] },
    ],
    uploadedImages: [{ authorId: "author-1", key: "image-1" }, { authorId: "author-1", key: "image-unrelated" }],
    recordingArtifacts: [{ ...owner, threadId: "thread-1", recordingId: "recording-1", r2Key: "video-1", status: "uploaded" }],
    gitOperations: [
      { ...owner, threadId: "thread-1", operationId: "operation-1" },
      { ...owner, threadId: "thread-2", operationId: "operation-2" },
    ],
  });
  // R2 deletions run through the component's mutation; record which keys they target.
  const runMutation = vi.fn();
  const deletedObjects = () => runMutation.mock.calls.map(([, args]) => (args as { key: string }).key).sort();
  return { ctx: { db, runMutation }, rows, deletedObjects };
}

describe("removing a thread", () => {
  it("deletes everything the thread owns, including recordings and their R2 objects, but keeps uploads", async () => {
    const { ctx, rows, deletedObjects } = seededContext();

    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });

    expect(rows("threads").map((thread) => thread.threadId)).toEqual(["thread-2"]);
    expect(rows("messages").map((message) => message.messageId)).toEqual(["user-2"]);
    expect(rows("gitOperations").map((operation) => operation.operationId)).toEqual(["operation-2"]);
    expect(rows("recordingArtifacts")).toEqual([]);
    expect(rows("uploadedImages").map((image) => image.key)).toEqual(["image-1", "image-unrelated"]);
    expect(deletedObjects()).toEqual(["parts-1", "video-1"]);
  });

  it("refuses another author's thread", async () => {
    const { ctx, rows } = seededContext();
    await expect(handlerOf(removeThread)(ctx, { authorId: "someone-else", threadId: "thread-1" }))
      .rejects.toThrow("UNAUTHORIZED");
    expect(rows("threads")).toHaveLength(2);
  });
});

describe("removing a project", () => {
  it("deletes its threads and everything they own, including git operations", async () => {
    const { ctx, rows, deletedObjects } = seededContext();

    await handlerOf(removeProject)(ctx, owner);

    for (const table of ["projects", "threads", "messages", "gitOperations", "recordingArtifacts"]) {
      expect(rows(table)).toEqual([]);
    }
    expect(rows("uploadedImages").map((image) => image.key)).toEqual(["image-1", "image-unrelated"]);
    expect(deletedObjects()).toEqual(["parts-1", "video-1"]);
  });
});

describe("ending a session-transport turn", () => {
  it("marks git status stale like a task-transport turn", async () => {
    const { db, rows } = fakeDb({
      threads: [{
        ...owner, threadId: "thread-1", currentRunId: "run-1", currentRunTransport: "session", isLive: true,
        agentSessionPersistenceTokenHashes: ["grant-1"],
      }],
    });

    await handlerOf(settleAgentSessionTurnInternal)({ db }, { threadId: "thread-1", tokenHash: "grant-1", runId: "run-1" });

    expect(rows("threads")[0]).toMatchObject({
      currentRunId: undefined,
      isLive: false,
      gitStatusInvalidationReason: "agent_changes",
      agentSessionPersistenceTokenHashes: undefined,
    });
  });
});

describe("uploading a recording while its thread is deleted", () => {
  const upload = { ...owner, threadId: "thread-1", recordingId: "recording-2", r2Key: "video-2", uploadAttemptId: "attempt-1" };

  it("refuses to reserve an upload for a deleted thread", async () => {
    const { ctx, rows } = seededContext();
    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });

    await expect(handlerOf(markUploadingInternal)(ctx, upload)).rejects.toThrow("UNAUTHORIZED");
    expect(rows("recordingArtifacts")).toEqual([]);
  });

  it("reports the deletion when the thread goes away mid-upload", async () => {
    const { ctx } = seededContext();
    await handlerOf(markUploadingInternal)(ctx, upload);
    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });

    await expect(handlerOf(markUploadedInternal)(ctx, upload)).resolves.toEqual({ applied: false, deleted: true });
    await expect(handlerOf(markFailedInternal)(ctx, { ...upload, error: "metadata sync failed" }))
      .resolves.toEqual({ deleted: true });
  });
});
