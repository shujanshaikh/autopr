import { describe, expect, it, vi } from "vite-plus/test";

const deleted = vi.hoisted(() => [] as string[]);
vi.mock("./lib/r2", async (importOriginal) => {
  const { Effect } = await import("effect");
  return {
    ...await importOriginal<typeof import("./lib/r2")>(),
    deleteR2Objects: (keys: ReadonlyArray<string>) => Effect.sync(() => {
      deleted.push(...keys);
    }),
  };
});

import { agentCommit, commitInternal, planAgentChangesInternal, files, history, overview, purgeExpiredVersionsInternal, remove, restore } from "./drive";
import { DRIVE_HISTORY_MS, DRIVE_QUOTA_BYTES, normalizeDrivePath } from "./lib/drive";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";

const commit = handlerOf(commitInternal);
const listFiles = handlerOf(files);
const readOverview = handlerOf(overview);
const listHistory = handlerOf(history);
const removeFile = handlerOf(remove);
const restoreVersion = handlerOf(restore);
const purge = handlerOf(purgeExpiredVersionsInternal);
const planAgent = handlerOf(planAgentChangesInternal);
const agentSave = handlerOf(agentCommit);

function context(seed: Parameters<typeof fakeDb>[0] = {}) {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "p1", authorId: "owner", repoFullName: "acme/app" }],
    threads: [{ threadId: "t1", projectId: "p1", authorId: "owner", title: "Write notes" }],
    ...seed,
  });
  const scheduled: unknown[] = [];
  const ctx = {
    db,
    auth: { getUserIdentity: async () => ({ subject: "owner" }) },
    scheduler: { runAfter: async (...args: unknown[]) => void scheduled.push(args) },
  };
  return { ctx, rows, scheduled };
}

const upsert = (path: string, sizeBytes: number, r2Key = `drive/owner/${path}`, drive = "project:p1") =>
  ({ drive, path, r2Key, sizeBytes });

describe("Drive commits", () => {
  it("creates and updates files with a version for each save", async () => {
    const { ctx, rows } = context();
    await commit(ctx as never, { authorId: "owner", threadId: "t1", upserts: [upsert("notes.md", 10, "k1")], deletes: [] });
    await commit(ctx as never, { authorId: "owner", threadId: "t1", upserts: [upsert("notes.md", 20, "k2")], deletes: [] });

    expect(await listFiles(ctx as never, { drive: "project:p1" })).toMatchObject([{ path: "notes.md", sizeBytes: 20, updatedByThreadId: "t1" }]);
    expect(rows("driveVersions").map(({ action, r2Key }) => ({ action, r2Key }))).toEqual([
      { action: "created", r2Key: "k1" },
      { action: "updated", r2Key: "k2" },
    ]);
    expect(((await listHistory(ctx as never, { drive: "project:p1" })) as unknown[])[0]).toMatchObject({
      path: "notes.md",
      thread: { threadId: "t1", title: "Write notes" },
    });
  });

  it("refuses changes past the 50 MB cap, marks the thread, and clears the mark after a save", async () => {
    const { ctx, rows } = context();
    await commit(ctx as never, { authorId: "owner", upserts: [upsert("big.bin", DRIVE_QUOTA_BYTES - 5, "k1", "personal")], deletes: [] });

    const full = await commit(ctx as never, { authorId: "owner", threadId: "t1", upserts: [upsert("more.md", 10)], deletes: [] });
    expect(full).toEqual({ status: "full", usedBytes: DRIVE_QUOTA_BYTES - 5, conflicts: [] });
    expect(rows("driveFiles")).toHaveLength(1);
    expect(rows("threads")[0]?.driveFullAt).toEqual(expect.any(Number));

    const shrink = await commit(ctx as never, {
      authorId: "owner",
      threadId: "t1",
      upserts: [upsert("more.md", 10)],
      deletes: [{ drive: "personal", path: "big.bin" }],
    });
    expect(shrink).toEqual({ status: "saved", usedBytes: 10, conflicts: [] });
    expect(rows("threads")[0]?.driveFullAt).toBeUndefined();
  });

  it("deletes a folder and restores a deleted file as a new version", async () => {
    const { ctx, rows } = context();
    await commit(ctx as never, {
      authorId: "owner",
      upserts: [upsert("skills/a/SKILL.md", 3, "ka"), upsert("skills/a/ref.md", 4, "kr"), upsert("skillsx.md", 5, "kx")],
      deletes: [],
    });
    expect(await removeFile(ctx as never, { drive: "project:p1", path: "skills/a", folder: true })).toBe(2);
    expect(rows("driveFiles").map((file) => file.path)).toEqual(["skillsx.md"]);

    const removedSkill = rows("driveVersions").find((version) => version.action === "deleted" && version.path === "skills/a/SKILL.md")!;
    await restoreVersion(ctx as never, { versionId: removedSkill._id as never });
    expect(rows("driveFiles").find((file) => file.path === "skills/a/SKILL.md")).toMatchObject({ r2Key: "ka", skillName: "a" });
    expect(rows("driveVersions")[rows("driveVersions").length - 1]).toMatchObject({ action: "restored", r2Key: "ka" });
  });

  it("keeps a newer version when an agent saves over a file that changed during its turn", async () => {
    const { ctx, rows } = context();
    await commit(ctx as never, { authorId: "owner", upserts: [upsert("a.md", 1, "user-edit"), upsert("b.md", 1, "b1")], deletes: [] });
    const result = await commit(ctx as never, {
      authorId: "owner",
      threadId: "t1",
      upserts: [{ ...upsert("a.md", 2, "agent"), baseKey: "mounted" }, { ...upsert("c.md", 2, "c1"), baseKey: null }],
      deletes: [{ drive: "project:p1", path: "b.md", baseKey: "stale" }],
    });
    expect(result).toMatchObject({ status: "saved", conflicts: ["a.md", "b.md"] });
    expect(rows("driveFiles").map(({ path, r2Key }) => ({ path, r2Key }))).toEqual([
      { path: "a.md", r2Key: "user-edit" },
      { path: "b.md", r2Key: "b1" },
      { path: "c.md", r2Key: "c1" },
    ]);
  });

  it("ignores stale agent edits when checking the quota before uploads", async () => {
    const { ctx, rows } = context();
    await commit(ctx as never, { authorId: "owner", upserts: [upsert("big.bin", DRIVE_QUOTA_BYTES - 5, "k1", "personal")], deletes: [] });
    const plan = await planAgent(ctx as never, {
      authorId: "owner",
      projectId: "p1",
      threadId: "t1",
      upserts: [{ drive: "project:p1", path: "deleted-meanwhile.md", sizeBytes: 100, baseKey: "gone" }, { drive: "project:p1", path: "small.md", sizeBytes: 3, baseKey: null }],
      deletes: [],
    });
    expect(plan).toEqual({ fits: true, usedBytes: DRIVE_QUOTA_BYTES - 5 });
    expect(rows("threads")[0]?.driveFullAt).toBeUndefined();
  });

  it("keeps the replaced contents restorable after older history was purged", async () => {
    const { ctx, rows } = context({
      driveFiles: [{ authorId: "owner", drive: "project:p1", path: "old.md", r2Key: "purged-history", sizeBytes: 4 }],
    });
    await commit(ctx as never, { authorId: "owner", upserts: [upsert("old.md", 5, "fresh")], deletes: [] });
    expect(rows("driveVersions").map(({ action, r2Key }) => ({ action, r2Key }))).toEqual([
      { action: "replaced", r2Key: "purged-history" },
      { action: "updated", r2Key: "fresh" },
    ]);
  });

  it("keeps a rename's source when its destination conflicts", async () => {
    const { ctx, rows } = context();
    await commit(ctx as never, { authorId: "owner", upserts: [upsert("a.md", 1, "ka"), upsert("b.md", 1, "other-turn")], deletes: [] });
    const result = await commit(ctx as never, {
      authorId: "owner",
      threadId: "t1",
      upserts: [{ ...upsert("b.md", 1, "renamed"), baseKey: null }],
      deletes: [{ drive: "project:p1", path: "a.md", baseKey: "ka" }],
    });
    expect(result).toMatchObject({ status: "saved", conflicts: ["b.md", "a.md"] });
    expect(rows("driveFiles").map(({ path, r2Key }) => ({ path, r2Key }))).toEqual([
      { path: "a.md", r2Key: "ka" },
      { path: "b.md", r2Key: "other-turn" },
    ]);
  });

  it("rejects a file where a folder is, and a folder where a file is, unless the old path is deleted", async () => {
    const { ctx, rows } = context();
    await commit(ctx as never, { authorId: "owner", upserts: [upsert("skills/a/SKILL.md", 1), upsert("notes", 1)], deletes: [] });
    await expect(commit(ctx as never, { authorId: "owner", upserts: [upsert("skills", 1)], deletes: [] })).rejects.toThrow();
    await expect(commit(ctx as never, { authorId: "owner", upserts: [upsert("notes/today.md", 1)], deletes: [] })).rejects.toThrow();
    await commit(ctx as never, { authorId: "owner", upserts: [upsert("notes/today.md", 1)], deletes: [{ drive: "project:p1", path: "notes" }] });
    expect(rows("driveFiles").map((file) => file.path)).toEqual(["skills/a/SKILL.md", "notes/today.md"]);
  });

  it("refuses commits to a project drive whose project is gone", async () => {
    const { ctx } = context();
    await expect(commit(ctx as never, { authorId: "owner", upserts: [upsert("a.md", 1, "k", "project:deleted")], deletes: [] }))
      .rejects.toThrow();
  });

  it("does not restore versions older than 24 hours", async () => {
    const { ctx, rows } = context({
      driveVersions: [{ authorId: "owner", drive: "personal", path: "a.md", action: "deleted", r2Key: "k", sizeBytes: 1, createdAt: 1 }],
    });
    await expect(restoreVersion(ctx as never, { versionId: rows("driveVersions")[0]!._id as never })).rejects.toThrow();
    expect(rows("driveFiles")).toEqual([]);
  });

  it("rejects another user's project drive", async () => {
    const { ctx } = context({ projects: [{ projectId: "p2", authorId: "someone-else", repoFullName: "other/app" }] });
    await expect(listFiles(ctx as never, { drive: "project:p2" })).rejects.toThrow();
  });
});

describe("Drive overview", () => {
  it("lists the user's Pilots by name, then age, without reading ordinary threads", async () => {
    const pilot = (threadId: string, title: string, face: string, authorId = "owner") =>
      ({ threadId, projectId: "p1", authorId, title, pilot: { face, automaticTurns: 0 } });
    const { ctx, rows } = context({
      threads: [
        { threadId: "ordinary", projectId: "p1", authorId: "owner", title: "Fix login" },
        { threadId: "crew", projectId: "p1", authorId: "owner", title: "Crew work", pilotThreadId: "web" },
        pilot("web", "Web", "aviator"),
        pilot("newer", "Mobile", "builder"),
        pilot("older", "Mobile", "scholar"),
        pilot("theirs", "Private", "aviator", "someone-else"),
      ],
    });
    await ctx.db.patch(rows("threads").find((row) => row.threadId === "newer")!._id, { _creationTime: 1_000 });
    const threadsRead: unknown[] = [];
    const db = {
      ...ctx.db,
      query: (table: string) => {
        const query = ctx.db.query(table);
        return {
          ...query,
          withIndex: (...args: Parameters<typeof query.withIndex>) => {
            const range = query.withIndex(...args);
            return {
              ...range,
              collect: async () => {
                const found = await range.collect();
                if (table === "threads") threadsRead.push(...found.map((row) => row.threadId));
                return found;
              },
            };
          },
        };
      },
    };

    const { drives } = await readOverview({ ...ctx, db } as never, {}) as { drives: Array<{ drive: string; label: string }> };

    expect(threadsRead.sort()).toEqual(["newer", "older", "web"]);
    expect(drives.map(({ drive, label }) => ({ drive, label }))).toEqual([
      { drive: "personal", label: "Personal" },
      { drive: "project:p1", label: "acme/app" },
      { drive: "pilot:older", label: "Pilot Mobile" },
      { drive: "pilot:newer", label: "Pilot Mobile" },
      { drive: "pilot:web", label: "Pilot Web" },
    ]);
  });
});

describe("Drive history", () => {
  it("purges versions after 24 hours and deletes objects nothing references", async () => {
    const old = Date.now() - DRIVE_HISTORY_MS - 1;
    const { ctx, rows } = context({
      driveFiles: [{ authorId: "owner", drive: "personal", path: "a.md", r2Key: "current", sizeBytes: 1 }],
      driveVersions: [
        { authorId: "owner", drive: "personal", path: "a.md", action: "created", r2Key: "old", sizeBytes: 1, createdAt: old },
        { authorId: "owner", drive: "personal", path: "a.md", action: "updated", r2Key: "current", sizeBytes: 1, createdAt: old },
      ],
    });
    deleted.length = 0;
    await purge(ctx as never, {});
    expect(rows("driveVersions")).toEqual([]);
    expect(deleted).toEqual(["old"]);
  });
});

describe("agentCommit", () => {
  it("never offers keys outside the author's Drive namespace for cleanup", async () => {
    const calls: unknown[] = [];
    const ctx = {
      runQuery: async (_ref: unknown, args: unknown) => {
        calls.push(args);
        return calls.length === 1 ? { authorId: "owner", projectId: "p1", threadId: "t1" } : [];
      },
      runMutation: async () => ({ status: "saved", usedBytes: 0, conflicts: [] }),
    };
    const result = await agentSave(ctx as never, {
      threadId: "t1",
      persistenceToken: "token",
      upserts: [{ scope: "project", path: "a.md", key: "messages/someone-else" }],
      deletes: [{ scope: "project", path: "b.md", baseKey: "k" }],
    });
    expect(calls[1]).toEqual({ keys: [] });
    expect(result).toMatchObject({ unstagedKeys: ["messages/someone-else"], deletesApplied: false });
  });
});

describe("normalizeDrivePath", () => {
  it("keeps paths inside the drive", () => {
    expect(normalizeDrivePath("/skills//deploy/./SKILL.md")).toBe("skills/deploy/SKILL.md");
    expect(normalizeDrivePath("../secrets")).toBeUndefined();
    expect(normalizeDrivePath("a/\nb")).toBeUndefined();
    expect(normalizeDrivePath("")).toBeUndefined();
  });
});
