import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { agentFilesInternal, agentGrantInternal, files, overview } from "./drive";
import { PURGE_STALLED_MS } from "./lib/cascadeDelete";
import { withPurgeScheduler } from "./lib/scheduler.test-helper";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import {
  earlierTurnsCost,
  getAssistantAgentPatchTargetInternal,
  listEarlierTurns,
  listLatestTurn,
  listThreadForAgentInternal,
  pageEarlierTurns,
  patchAssistantInternal,
} from "./messages";
import { getScreenshotKeyInternal, markFailedInternal, markUploadedInternal, markUploadingInternal } from "./recordingArtifacts";
import { getThreadEnvironmentInternal, removeInternal as removeProject } from "./projects";
import {
  fork,
  get as getThread,
  getLatestGitOperation,
  listForSidebar,
  listForTabs,
  listSettledForSidebar,
  removeInternal as removeThread,
  searchForSidebar,
} from "./threads";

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

type Page = { page: unknown[] };
const pick = (field: string, rows: unknown) => (rows as Array<Record<string, unknown>>).map((row) => row[field]);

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

describe("removing a thread with many side threads", () => {
  it("finishes although one batch cannot look at all of them", async () => {
    const { ctx, rows, runAll } = seededContext({
      threads: [{ ...owner, threadId: "thread-1" }, ...Array.from({ length: 300 }, (_, index) => ({ ...owner, threadId: `side-${index}`, parentThreadId: "thread-1" }))],
      messages: turns("side-299", 2, 1),
    });
    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });
    await runAll();
    for (const table of ["threads", "messages", "purges"]) expect(rows(table)).toEqual([]);
  });
});

describe("a purge that stops", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  const restartLater = async (purge: ReturnType<typeof seededContext>) => {
    vi.setSystemTime(Date.now() + PURGE_STALLED_MS + 1);
    await purge.restartStalled();
  };

  it("is started again smaller, and grows back one step a minute", async () => {
    const purge = seededContext({ messages: turns("thread-1", 10, 20), recordingArtifacts: [] });
    const { ctx, rows, ran, runAll, runJob, deletedObjects } = purge;
    await handlerOf(removeThread)(ctx, { authorId: "author-1", threadId: "thread-1" });
    const attempts: unknown[] = [];
    const run = async (job: (typeof ran)[number]) => {
      attempts.push(rows("purges")[0]!.attempt);
      if (attempts.length <= 3) throw new Error("Too many bytes read");
      vi.setSystemTime(Date.now() + 60_000);
      await runJob(job);
    };
    for (let restart = 0; restart < 4; restart += 1) {
      await runAll(run);
      await restartLater(purge);
    }

    expect(attempts.slice(0, 8)).toEqual([0, 1, 2, 3, 2, 1, 0, 0]);
    for (const table of ["messages", "purges"]) expect(rows(table)).toEqual([]);
    expect(deletedObjects()).toEqual(pieceKeys("thread-1", 10, 20));
  });

  it("does not wait again and again when full-size batches never work", async () => {
    const purge = seededContext({ messages: turns("thread-1", 30, 20), recordingArtifacts: [] });
    await handlerOf(removeThread)(purge.ctx, { authorId: "author-1", threadId: "thread-1" });
    let restarts = 0;
    while (purge.rows("purges").length > 0 && restarts < 10) {
      await purge.runAll(async (job) => {
        if (purge.rows("purges")[0]!.attempt === 0) throw new Error("Too many bytes read");
        vi.setSystemTime(Date.now() + 1_000);
        await purge.runJob(job);
      });
      if (purge.rows("purges").length === 0) break;
      restarts += 1;
      await restartLater(purge);
    }
    expect(restarts).toBe(1);
    expect(purge.deletedObjects()).toEqual(pieceKeys("thread-1", 30, 20));
  });

  it("is soon back at full size after a long outage", async () => {
    const purge = seededContext({ messages: turns("thread-1", 1, 1) });
    await handlerOf(removeThread)(purge.ctx, { authorId: "author-1", threadId: "thread-1" });
    for (let restart = 0; restart < 300; restart += 1) await restartLater(purge);
    expect(purge.rows("purges")[0]!.attempt).toBe(5);
  });

  it("is left alone while it makes progress", async () => {
    const purge = seededContext({ messages: turns("thread-1", 10, 20) });
    await handlerOf(removeThread)(purge.ctx, { authorId: "author-1", threadId: "thread-1" });
    for (let minute = 0; minute < 4; minute += 1) {
      vi.setSystemTime(Date.now() + PURGE_STALLED_MS / 2);
      await purge.runNext();
      await purge.restartStalled();
      expect(purge.jobs.filter((job) => job.state.kind === "pending")).toHaveLength(1);
    }
  });

  it("deletes everything exactly once when it runs twice at the same time, and goes on as one", async () => {
    const purge = seededContext({ messages: turns("thread-1", 10, 20), recordingArtifacts: [] });
    await handlerOf(removeThread)(purge.ctx, { authorId: "author-1", threadId: "thread-1" });
    await restartLater(purge);
    expect(purge.jobs).toHaveLength(2);
    await purge.runNext();
    await purge.runNext();
    expect(purge.jobs.filter((job) => job.state.kind === "pending")).toHaveLength(1);
    await purge.runAll();
    for (const table of ["messages", "purges"]) expect(purge.rows(table)).toEqual([]);
    expect(purge.deletedObjects()).toEqual(pieceKeys("thread-1", 10, 20));
  });

  it("still makes progress at the smallest size", async () => {
    const { ctx, rows, runAll, runJob } = seededContext({
      threads: Array.from({ length: 3 }, (_, index) => ({ ...owner, threadId: `thread-${index}`, pilot: { face: "a", automaticTurns: 0 } })),
      messages: [...turns("thread-0", 2, 3), ...turns("thread-2", 2, 3)],
      driveFiles: ["project:project-1", "pilot:thread-1"].flatMap((drive) => [1, 2, 3].map((file) =>
        ({ authorId: "author-1", drive, path: `${file}`, r2Key: `${drive}-${file}`, sizeBytes: 1 }))),
    });
    await handlerOf(removeProject)(ctx, owner);
    await runAll(async (job) => {
      rows("purges")[0]!.attempt = 5_000;
      await runJob(job);
    });
    for (const table of ["threads", "messages", "driveFiles", "gitOperations", "recordingArtifacts", "threadEnvironments", "purges"]) expect(rows(table)).toEqual([]);
  });
});

describe("removing a project", () => {
  it("deletes its threads and everything they own, including git operations", async () => {
    const { ctx, rows, deletedObjects, runAll } = seededContext();

    await handlerOf(removeProject)(ctx, owner);
    for (const table of ["projects", "projectEnvironments"]) expect(rows(table)).toEqual([]);
    await runAll();

    for (const table of ["threads", "threadEnvironments", "messages", "gitOperations", "recordingArtifacts", "purges"]) {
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

  it("shows nothing of a project of any size from the click on, and touches no other project", async () => {
    const threadId = "thread-599";
    const other = { authorId: "author-1", projectId: "project-2", title: "Fix logout", createdAt: 0, updatedAt: Date.now() };
    const running = { status: "running", runId: "run-1", assistantMessageId: `${threadId}-a2` };
    const { ctx, rows, runAll } = seededContext({
      projects: [{ ...owner }, { ...other, repoFullName: "acme/other" }],
      threads: [
        ...Array.from({ length: 600 }, (_, index) => ({
          ...owner, threadId: `thread-${index}`, title: "Fix login", createdAt: 0, updatedAt: index % 2 ? Date.now() : 1,
        })).map((thread) => thread.threadId === threadId ? { ...thread, pilot: { face: "a", automaticTurns: 0 }, run: running } : thread),
        { ...other, threadId: "other" },
      ],
      threadEnvironments: Array.from({ length: 600 }, (_, index) => ({ projectId: "project-1", threadId: `thread-${index}`, ciphertext: "sealed" })),
      messages: [
        ...turns(threadId, 3, 1).map((message) => ({ ...message, agentPersistenceTokenHash: "token" })),
        { ...other, threadId: "other", messageId: "kept", role: "user", parts: [] },
      ],
      recordingArtifacts: [{ ...owner, threadId, recordingId: `screenshot-${screenshotId}`, r2Key: "video-1", status: "uploaded" }],
      driveFiles: ["project:project-1", `pilot:${threadId}`, "personal"].map((drive) => ({ authorId: "author-1", drive, path: "a", r2Key: drive, sizeBytes: 1 })),
    });
    const thread = { threadId };
    const agent = { ...thread, assistantMessageId: running.assistantMessageId, tokenHash: "token" };
    const paginationOpts = { numItems: 1000, cursor: null };
    const readers: Record<string, () => unknown> = {
      sidebar: async () => pick("threadId", await handlerOf(listForSidebar)(ctx, {})),
      settled: async () => pick("threadId", (await handlerOf(listSettledForSidebar)(ctx, { settledBefore: 5, paginationOpts }) as Page).page),
      search: async () => pick("threadId", await handlerOf(searchForSidebar)(ctx, { search: "fix" })),
      tabs: async () => pick("threadId", await handlerOf(listForTabs)(ctx, { threadIds: [threadId, "other"] })),
      thread: () => handlerOf(getThread)(ctx, thread),
      latestTurn: () => handlerOf(listLatestTurn)(ctx, thread),
      earlierTurns: () => handlerOf(listEarlierTurns)(ctx, thread),
      page: async () => (await handlerOf(pageEarlierTurns)(ctx, { ...thread, paginationOpts }) as Page).page,
      cost: async () => (await handlerOf(earlierTurnsCost)(ctx, { ...thread, since: 0 }) as { total: number }).total,
      screenshot: () => handlerOf(getScreenshotKeyInternal)(ctx, { ...thread, screenshotId }),
      drives: async () => pick("drive", (await handlerOf(overview)(ctx, {}) as { drives: unknown }).drives),
      pilotDrive: () => handlerOf(files)(ctx, { drive: `pilot:${threadId}` }),
      agentDrive: async () => pick("key", (await handlerOf(agentFilesInternal)(ctx, { ...owner, pilotThreadId: threadId }) as { files: unknown }).files),
      secrets: () => handlerOf(getThreadEnvironmentInternal)(ctx, { ...owner, ...thread }),
      gitOperation: () => handlerOf(getLatestGitOperation)(ctx, thread),
      agentHistory: () => handlerOf(listThreadForAgentInternal)(ctx, { ...agent, limit: 5 }),
      agentSaveTarget: () => handlerOf(getAssistantAgentPatchTargetInternal)(ctx, agent),
      agentSave: () => handlerOf(patchAssistantInternal)(ctx, {
        ...thread, assistantMessageId: agent.assistantMessageId, base: [], parts: [], agentPersistenceTokenHash: "token",
      }),
      agentGrant: () => handlerOf(agentGrantInternal)(ctx, agent),
      fork: () => handlerOf(fork)(ctx, { threadId: "thread-1", messageId: "any" }),
    };
    const answers = async () => Object.fromEntries(await Promise.all(Object.entries(readers).map(async ([name, read]) =>
      [name, await Promise.resolve().then(read).catch((error: Error) => /UNAUTHORIZED|GRANT_INVALID/.exec(error.message)?.[0] ?? error)] as const)));
    const before = await answers();
    expect(before).toMatchObject({ tabs: [threadId, "other"], cost: 2, screenshot: "video-1", secrets: { ciphertext: "sealed" }, agentHistory: { older: true } });

    await handlerOf(removeProject)(ctx, owner);
    expect(rows("threads")).toHaveLength(601);
    const refused = "UNAUTHORIZED", invalid = "GRANT_INVALID";
    const gone = {
      sidebar: ["other"], settled: [], search: ["other"], tabs: ["other"], thread: null,
      latestTurn: [], earlierTurns: [], page: [], cost: 0, screenshot: null,
      drives: ["personal", "project:project-2"], pilotDrive: refused, agentDrive: ["personal"], secrets: refused, gitOperation: refused,
      agentHistory: invalid, agentSaveTarget: invalid, agentSave: invalid, agentGrant: invalid, fork: refused,
    };
    expect(await answers()).toEqual(gone);

    await runAll();
    expect(await answers()).toEqual(gone);
    expect(rows("threads").map((row) => row.threadId)).toEqual(["other"]);
    expect(rows("messages").map((message) => message.messageId)).toEqual(["kept"]);
    expect(rows("driveFiles").map((file) => file.drive)).toEqual(["personal"]);
    for (const table of ["threadEnvironments", "recordingArtifacts", "purges"]) expect(rows(table)).toEqual([]);
  }, 20_000);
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
