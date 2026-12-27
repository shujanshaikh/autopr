import { describe, expect, it, vi } from "vite-plus/test";

import { withPurgeScheduler } from "./lib/scheduler.test-helper";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { earlierTurnsCost, listEarlierTurns, listLatestTurn, pageEarlierTurns } from "./messages";
import { getScreenshotKeyInternal, markFailedInternal, markUploadedInternal, markUploadingInternal } from "./recordingArtifacts";
import { removeInternal as removeProject } from "./projects";
import { fork, removeInternal as removeThread } from "./threads";

const owner = { authorId: "author-1", projectId: "project-1" };
const screenshotId = "a".repeat(64);
const mib = 1024 * 1024;

function seededContext(seed: Parameters<typeof fakeDb>[0] = {}) {
  const { db, rows } = fakeDb({
    projects: [{ ...owner }],
    projectEnvironments: [{ projectId: "project-1", ciphertext: "sealed" }],
    threads: [{ ...owner, threadId: "thread-1" }, { ...owner, threadId: "thread-2" }],
    threadEnvironments: [
      { projectId: "project-1", threadId: "thread-1", ciphertext: "sealed" },
      { projectId: "project-1", threadId: "thread-2", ciphertext: "sealed" },
    ],
    messages: [
      {
        ...owner, threadId: "thread-1", messageId: "user-1", role: "user", createdAt: 1,
        parts: [{ type: "text", text: "Fix it" }, { type: "file", providerMetadata: { autopr: { r2Key: "image-1" } } }],
      },
      { ...owner, threadId: "thread-1", messageId: "assistant-1", role: "assistant", createdAt: 1, parts: [], partsPieces: ["p1"], partsOpenPiece: "p2" },
      { ...owner, threadId: "thread-2", messageId: "user-2", role: "user", createdAt: 2, parts: [] },
    ],
    uploadedImages: [{ authorId: "author-1", key: "image-1" }, { authorId: "author-1", key: "image-unrelated" }],
    recordingArtifacts: [{ ...owner, threadId: "thread-1", recordingId: `screenshot-${screenshotId}`, r2Key: "video-1", status: "uploaded" }],
    gitOperations: [
      { ...owner, threadId: "thread-1", operationId: "operation-1" },
      { ...owner, threadId: "thread-2", operationId: "operation-2" },
    ],
    ...seed,
  });
  const runMutation = vi.fn();
  const deletedObjects = () => runMutation.mock.calls.map(([, args]) => (args as { key: string }).key).sort();
  const auth = { getUserIdentity: async () => ({ subject: "author-1" }) };
  const purge = withPurgeScheduler({ db, runMutation, auth });
  const largestBatch = async () => {
    let largest = 0;
    while (await (async () => {
      const before = runMutation.mock.calls.length;
      const ran = await purge.runNext();
      largest = Math.max(largest, runMutation.mock.calls.length - before);
      return ran;
    })());
    return largest;
  };
  return { ...purge, rows, deletedObjects, largestBatch };
}

const turns = (threadId: string, count: number, pieces: number, text = "") => Array.from({ length: count }, (_, index) => [
  { ...owner, threadId, messageId: `${threadId}-u${index}`, role: "user", createdAt: index, parts: [{ type: "text", text }] },
  {
    ...owner, threadId, messageId: `${threadId}-a${index}`, role: "assistant", createdAt: index, parts: [],
    partsPieces: Array.from({ length: pieces }, (_piece, piece) => `p${piece}`),
    metadata: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: { total: 1 } } },
  },
]).flat();

const pieceKeys = (threadId: string, count: number, pieces: number) => Array.from({ length: count }, (_, index) =>
  Array.from({ length: pieces }, (_piece, piece) => `assistant-message-parts/author-1/${threadId}/${threadId}-a${index}/p${piece}.json`)).flat().sort();

describe("removing a thread", () => {
  it("deletes everything the thread owns, including recordings and their R2 objects, but keeps uploads", async () => {
    const { ctx, rows, deletedObjects, runAll } = seededContext();

    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });
    await runAll();

    expect(rows("threads").map((thread) => thread.threadId)).toEqual(["thread-2"]);
    expect(rows("threadEnvironments").map((environment) => environment.threadId)).toEqual(["thread-2"]);
    expect(rows("messages").map((message) => message.messageId)).toEqual(["user-2"]);
    expect(rows("gitOperations").map((operation) => operation.operationId)).toEqual(["operation-2"]);
    expect(rows("recordingArtifacts")).toEqual([]);
    expect(rows("uploadedImages").map((image) => image.key)).toEqual(["image-1", "image-unrelated"]);
    expect(deletedObjects()).toEqual([
      "assistant-message-parts/author-1/thread-1/assistant-1/p1.json",
      "assistant-message-parts/author-1/thread-1/assistant-1/p2.json",
      "video-1",
    ]);
  });

  it("refuses another author's thread, and one that is already deleted", async () => {
    const { ctx, rows, jobs } = seededContext();
    await expect(handlerOf(removeThread)(ctx, { authorId: "someone-else", threadId: "thread-1" }))
      .rejects.toThrow("UNAUTHORIZED");
    expect(rows("threads")).toHaveLength(2);

    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });
    const scheduled = jobs.length;
    await expect(handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" })).rejects.toThrow("UNAUTHORIZED");
    expect(jobs).toHaveLength(scheduled);
  });

  it("shows nothing of the thread and keeps no secret of it before the first batch runs", async () => {
    const { ctx, rows } = seededContext({ messages: turns("thread-1", 3, 1) });
    const args = { threadId: "thread-1" };
    expect(await handlerOf(earlierTurnsCost)(ctx, { ...args, since: 0 })).toMatchObject({ total: 2 });
    expect(await handlerOf(getScreenshotKeyInternal)(ctx, { ...args, screenshotId })).toBe("video-1");

    await handlerOf(removeThread)(ctx, { authorId: "author-1", ...args });

    expect(rows("messages")).toHaveLength(6);
    expect(await handlerOf(listEarlierTurns)(ctx, args)).toEqual([]);
    expect(await handlerOf(listLatestTurn)(ctx, args)).toEqual([]);
    expect(await handlerOf(pageEarlierTurns)(ctx, { ...args, paginationOpts: { numItems: 10, cursor: null } })).toMatchObject({ page: [] });
    expect(await handlerOf(earlierTurnsCost)(ctx, { ...args, since: 0 })).toMatchObject({ total: 0 });
    expect(await handlerOf(getScreenshotKeyInternal)(ctx, { ...args, screenshotId })).toBeNull();
    expect(rows("threadEnvironments").map((environment) => environment.threadId)).toEqual(["thread-2"]);
  });

  it("deletes a long thread in batches that stay small, also when one reply has many pieces", async () => {
    for (const [count, pieces] of [[60, 20], [1, 300]] as const) {
      const { ctx, rows, ran, deletedObjects, largestBatch } = seededContext({ messages: turns("thread-1", count, pieces), recordingArtifacts: [] });
      await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });
      expect(deletedObjects()).toEqual([]);

      expect(await largestBatch()).toBe(40);
      expect(ran.filter((job) => job.name === "purge:runInternal").length).toBeGreaterThanOrEqual(count * pieces / 40);
      expect(rows("messages")).toEqual([]);
      expect(deletedObjects()).toEqual(pieceKeys("thread-1", count, pieces));
    }
  });

  it("splits very large messages over several batches", async () => {
    const { ctx, rows, ran, runAll } = seededContext({ messages: turns("thread-1", 12, 0, "x".repeat(mib * 0.9)) });
    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });
    await runAll();
    expect(ran.filter((job) => job.name === "purge:runInternal").length).toBeGreaterThanOrEqual(4);
    expect(rows("messages")).toEqual([]);
  });
});

describe("a batch that fails", () => {
  it("is retried smaller, until everything is gone", async () => {
    const { ctx, rows, ran, deletedObjects, runAll } = seededContext({ messages: turns("thread-1", 10, 20), recordingArtifacts: [] });
    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });

    const run = vi.fn();
    const failed: number[] = [];
    await runAll(async (job) => {
      const { attempt } = job.args as { attempt: number };
      if (job.name === "purge:runInternal" && attempt < 3) {
        failed.push(attempt);
        throw new Error("Too many bytes read");
      }
      run(job.name);
      const { retryInternal, runInternal } = await import("./purge");
      await handlerOf(job.name === "purge:runInternal" ? runInternal : retryInternal)(ctx, job.args);
    });

    expect(failed).toEqual([0, 1, 2]);
    expect(rows("messages")).toEqual([]);
    expect(deletedObjects()).toEqual(pieceKeys("thread-1", 10, 20));
    expect(ran.filter((job) => job.name === "purge:runInternal" && job.state.kind === "success")).toHaveLength(40 + 1);
  });

  it("is not started a second time while it still waits to run", async () => {
    const { ctx, jobs } = seededContext();
    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });
    const { retryInternal } = await import("./purge");
    await handlerOf(retryInternal)(ctx, jobs[1]!.args);
    expect(jobs.filter((job) => job.name === "purge:runInternal")).toHaveLength(1);
    expect(jobs.filter((job) => job.name === "purge:retryInternal")).toHaveLength(4);
  });

  it("is still retried, once, when the job that would retry it fails too", async () => {
    const { ctx, rows, ran, runAll } = seededContext({ messages: turns("thread-1", 2, 1), recordingArtifacts: [] });
    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });
    const { retryInternal, runInternal } = await import("./purge");
    await runAll(async (job) => {
      if (ran.length <= 2) throw new Error("Too many writes per second");
      await handlerOf(job.name === "purge:runInternal" ? runInternal : retryInternal)(ctx, job.args);
    });
    expect(ran.filter((job) => job.name === "purge:runInternal")).toHaveLength(2);
    expect(rows("messages")).toEqual([]);
  });

  it("still makes progress at the smallest size", async () => {
    const { ctx, rows, runAll } = seededContext({
      threads: Array.from({ length: 3 }, (_, index) => ({ ...owner, threadId: `thread-${index}`, pilot: { face: "a", automaticTurns: 0 } })),
      messages: [...turns("thread-0", 2, 3), ...turns("thread-2", 2, 3)],
      driveFiles: ["project:project-1", "pilot:thread-1"].flatMap((drive) => [1, 2, 3].map((file) =>
        ({ authorId: "author-1", drive, path: `${file}`, r2Key: `${drive}-${file}`, sizeBytes: 1 }))),
    });
    const { schedulePurge } = await import("./lib/cascadeDelete");
    const { runMutationHandler } = await import("./lib/functions");
    await runMutationHandler(ctx as never, schedulePurge(owner, 60));
    await runAll();
    for (const table of ["threads", "messages", "driveFiles", "gitOperations", "recordingArtifacts", "threadEnvironments"]) expect(rows(table)).toEqual([]);
  });
});

describe("removing a project", () => {
  it("deletes its threads and everything they own, including git operations", async () => {
    const { ctx, rows, deletedObjects, runAll } = seededContext();

    await handlerOf(removeProject)(ctx, owner);
    for (const table of ["projects", "projectEnvironments", "threads", "threadEnvironments"]) expect(rows(table)).toEqual([]);
    await runAll();

    for (const table of ["messages", "gitOperations", "recordingArtifacts"]) {
      expect(rows(table)).toEqual([]);
    }
    expect(rows("uploadedImages").map((image) => image.key)).toEqual(["image-1", "image-unrelated"]);
    expect(deletedObjects()).toEqual([
      "assistant-message-parts/author-1/thread-1/assistant-1/p1.json",
      "assistant-message-parts/author-1/thread-1/assistant-1/p2.json",
      "video-1",
    ]);
  });

  it("empties the project's and its Pilots' Drives but keeps files another Drive still uses", async () => {
    const file = (drive: string, path: string, r2Key: string) => ({ authorId: "author-1", drive, path, r2Key, sizeBytes: 1, createdAt: 1 });
    const { ctx, rows, deletedObjects, runAll } = seededContext({
      threads: [{ ...owner, threadId: "pilot-1", pilot: { face: "a", automaticTurns: 0 } }],
      messages: [], recordingArtifacts: [],
      driveFiles: [file("project:project-1", "a", "k1"), file("project:project-1", "b", "k2"), file("pilot:pilot-1", "c", "k3"), file("personal", "b", "k2")],
      driveVersions: [file("project:project-1", "a", "k1"), file("project:project-1", "a", "k0"), file("project:project-2", "a", "k9")],
    });
    await handlerOf(removeProject)(ctx, owner);
    await runAll();
    expect(rows("driveFiles").map((row) => row.drive)).toEqual(["personal"]);
    expect(rows("driveVersions").map((row) => row.drive)).toEqual(["project:project-2"]);
    expect(deletedObjects()).toEqual(["k0", "k1", "k3"]);
  });

  it("also removes a fork made after the project was deleted, and nothing of another project", async () => {
    const threads = Array.from({ length: 400 }, (_, index) => ({ ...owner, threadId: `thread-${index}`, title: "Fix login", createdAt: 0, updatedAt: 0 }));
    const other = { authorId: "author-1", projectId: "project-2" };
    const { ctx, rows, runAll } = seededContext({
      threads: [...threads, { ...other, threadId: "other" }],
      messages: [...turns("thread-399", 1, 1), { ...other, threadId: "other", messageId: "kept", role: "user", parts: [] }],
    });
    await handlerOf(removeProject)(ctx, owner);
    expect(rows("threads").length).toBeGreaterThan(1);
    const forkId = await handlerOf(fork)(ctx, { threadId: "thread-399", messageId: "thread-399-a0" });
    expect(rows("messages").some((message) => message.threadId === forkId)).toBe(true);
    await runAll();
    expect(rows("threads").map((thread) => thread.threadId)).toEqual(["other"]);
    expect(rows("messages").map((message) => message.messageId)).toEqual(["kept"]);
  });
});

describe("uploading a recording while its thread is deleted", () => {
  const upload = { ...owner, threadId: "thread-1", recordingId: "recording-2", r2Key: "video-2", uploadAttemptId: "attempt-1" };

  it("refuses to reserve an upload for a deleted thread", async () => {
    const { ctx, rows, runAll } = seededContext();
    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });

    await expect(handlerOf(markUploadingInternal)(ctx, upload)).rejects.toThrow("UNAUTHORIZED");
    await runAll();
    expect(rows("recordingArtifacts")).toEqual([]);
  });

  it("reports the deletion when the thread goes away mid-upload", async () => {
    const { ctx, runAll } = seededContext();
    await handlerOf(markUploadingInternal)(ctx, upload);
    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });
    await runAll();

    await expect(handlerOf(markUploadedInternal)(ctx, upload)).resolves.toEqual({ applied: false, deleted: true });
    await expect(handlerOf(markFailedInternal)(ctx, { ...upload, error: "metadata sync failed" }))
      .resolves.toEqual({ deleted: true });
  });
});
