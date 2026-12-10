import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vite-plus/test";

import { type DriveMountFile, mountDrive, parseDriveListing } from "./drive";
import { fakeHandle, fakeSession } from "./test/sandboxes";

const WORK_DIR = "/repo";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "autopr-drive-"));
  roots.push(root);
  mkdirSync(join(root, WORK_DIR), { recursive: true });
  const local = (path: string) => join(root, WORK_DIR, ".autopr/drive", path);
  const session = fakeSession({
    run: (async (command: string, options?: { cwd?: string }) => {
      const result = spawnSync("bash", ["-c", command.replaceAll(`${WORK_DIR}/`, `${join(root, WORK_DIR)}/`)], {
        cwd: join(root, options?.cwd ?? "/"),
        encoding: "utf8",
      });
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: "", timedOut: false };
    }) as never,
    files: {
      write: async (path: string, data: string | Uint8Array) => {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), data);
      },
      read: async (path: string) => new Uint8Array(readFileSync(join(root, path))),
    } as never,
  }, { workDir: WORK_DIR, handle: fakeHandle() });
  return { session, local };
}

function remote(path: string, key: string, text: string, loads: string[], scope: DriveMountFile["scope"] = "project"): DriveMountFile {
  return { scope, path, key, load: Effect.sync(() => {
    loads.push(path);
    return new TextEncoder().encode(text);
  }) };
}

const mountOf = (files: DriveMountFile[], root = ".autopr/drive/t1") => ({ root, files, usedBytes: 0, quotaBytes: 1_000 });

describe("mountDrive", () => {
  it.effect("downloads files once, keeps git out, and reports edits, new files, and deletions", () => Effect.gen(function* () {
    const { session, local } = sandbox();
    const loads: string[] = [];
    const first = yield* mountDrive(session, mountOf([
      remote("notes/today.md", "k1", "hello", loads),
      remote("AGENTS.md", "k2", "rules", loads, "personal"),
    ]));
    expect(readFileSync(local("t1/project/notes/today.md"), "utf8")).toBe("hello");
    expect(readFileSync(local(".gitignore"), "utf8")).toBe("*\n");
    expect(loads).toEqual(["notes/today.md", "AGENTS.md"]);
    expect(yield* first.changes).toEqual({ upserts: [], deletes: [] });

    writeFileSync(local("t1/project/notes/today.md"), "hello again");
    writeFileSync(local("t1/project/new.txt"), "new");
    unlinkSync(local("t1/personal/AGENTS.md"));
    const changes = yield* first.changes;
    expect(changes.upserts.map(({ scope, path, size }) => `${scope}:${path}:${size}`).sort()).toEqual([
      "project:new.txt:3",
      "project:notes/today.md:11",
    ]);
    expect(changes.deletes).toEqual([{ scope: "personal", path: "AGENTS.md", baseKey: "k2" }]);
    expect(changes.upserts.find((file) => file.path === "notes/today.md")?.baseKey).toBe("k1");
    expect(changes.upserts.find((file) => file.path === "new.txt")?.baseKey).toBeUndefined();
    const bytes = yield* changes.upserts.find((file) => file.path === "new.txt")!.read;
    expect(new TextDecoder().decode(bytes)).toBe("new");

    yield* first.saved(changes.upserts.map((file) => ({ ...file, key: `${file.path}-v2` })), changes.deletes);
    expect(yield* first.changes).toEqual({ upserts: [], deletes: [] });

    loads.length = 0;
    yield* mountDrive(session, mountOf([
      remote("notes/today.md", "notes/today.md-v2", "hello again", loads),
      remote("new.txt", "new.txt-v2", "new", loads),
    ]));
    expect(loads).toEqual([]);
  }));

  it.effect("replaces stale and unsaved local copies and removes files that left Drive", () => Effect.gen(function* () {
    const { session, local } = sandbox();
    const loads: string[] = [];
    yield* mountDrive(session, mountOf([remote("a.md", "k1", "one", loads), remote("dir/b.md", "k2", "two", loads)]));
    writeFileSync(local("t1/project/a.md"), "unsaved edit");

    loads.length = 0;
    const next = yield* mountDrive(session, mountOf([remote("a.md", "k1", "one", loads)]));
    expect(loads).toEqual(["a.md"]);
    expect(readFileSync(local("t1/project/a.md"), "utf8")).toBe("one");
    expect(existsSync(local("t1/project/dir"))).toBe(false);
    expect(yield* next.changes).toEqual({ upserts: [], deletes: [] });
  }));
});

describe("the Pilot's Drive", () => {
  it.effect("is mounted and saved only for a Pilot or its crew", () => Effect.gen(function* () {
    const { session, local } = sandbox();
    const loads: string[] = [];
    const files = [remote("NOTES.md", "k1", "plan", loads, "pilot"), remote("a.md", "k2", "one", loads)];

    const plain = yield* mountDrive(session, mountOf(files, ".autopr/drive/plain"));
    expect(existsSync(local("plain/pilot"))).toBe(false);
    mkdirSync(local("plain/pilot"), { recursive: true });
    writeFileSync(local("plain/pilot/NOTES.md"), "written by a thread outside the crew");
    expect(yield* plain.changes).toEqual({ upserts: [], deletes: [] });

    const crew = yield* mountDrive(session, { ...mountOf(files, ".autopr/drive/crew"), pilotRole: "crew" });
    expect(readFileSync(local("crew/pilot/NOTES.md"), "utf8")).toBe("plan");
    mkdirSync(local("crew/pilot/reports"), { recursive: true });
    writeFileSync(local("crew/pilot/reports/login.md"), "done");
    expect((yield* crew.changes).upserts.map(({ scope, path }) => `${scope}:${path}`)).toEqual(["pilot:reports/login.md"]);

    yield* mountDrive(session, mountOf([remote("a.md", "k2", "one", loads)], ".autopr/drive/crew"));
    expect(existsSync(local("crew/pilot"))).toBe(false);
    expect(readFileSync(local("crew/project/a.md"), "utf8")).toBe("one");
  }));
});

describe("concurrent threads on a shared machine", () => {
  it.effect("keep separate Drive folders, so one mount never touches another thread's unsaved edits", () => Effect.gen(function* () {
    const { session, local } = sandbox();
    const loads: string[] = [];
    const first = yield* mountDrive(session, mountOf([remote("notes.md", "k1", "v1", loads)], ".autopr/drive/thread-a"));
    writeFileSync(local("thread-a/project/notes.md"), "unsaved by thread a");
    writeFileSync(local("thread-a/project/draft.md"), "new in thread a");

    yield* mountDrive(session, mountOf([remote("notes.md", "k1", "v1", loads)], ".autopr/drive/thread-b"));
    expect(readFileSync(local("thread-a/project/notes.md"), "utf8")).toBe("unsaved by thread a");
    expect(readFileSync(local("thread-b/project/notes.md"), "utf8")).toBe("v1");
    expect((yield* first.changes).upserts.map((file) => file.path).sort()).toEqual(["draft.md", "notes.md"]);
  }));
});

describe("parseDriveListing", () => {
  it("joins sizes and hashes and skips files outside the scopes", () => {
    const hash = "a".repeat(64);
    expect([...parseDriveListing(`  3 project/a b.md\n  4 other/x\n  7 total\n--autopr-drive-hashes--\n${hash}  project/a b.md\n${hash}  other/x\n`)])
      .toEqual([["project/a b.md", { sha256: hash, size: 3 }]]);
  });
});

