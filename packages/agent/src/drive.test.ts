import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vite-plus/test";

import { attachDrive, DriveSyncError, type DriveMountFile, mountDrive, parseDriveListing, sha256Hex } from "./drive";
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
  const calls: string[] = [];
  const session = fakeSession({
    run: (async (command: string, options?: { cwd?: string }) => {
      calls.push("run");
      const result = spawnSync("bash", ["-c", command.replaceAll(`${WORK_DIR}/`, `${join(root, WORK_DIR)}/`)], {
        cwd: join(root, options?.cwd ?? "/"),
        encoding: "utf8",
      });
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: "", timedOut: false };
    }) as never,
    files: {
      write: async (path: string, data: string | Uint8Array) => {
        calls.push(`write ${path.slice(path.lastIndexOf("/") + 1)}`);
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), data);
      },
      read: async (path: string) => new Uint8Array(readFileSync(join(root, path))),
    } as never,
  }, { workDir: WORK_DIR, handle: fakeHandle() });
  return { session, local, calls };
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

  it.effect("replaces edits of files that changed in Drive and removes files that left it", () => Effect.gen(function* () {
    const { session, local } = sandbox();
    const loads: string[] = [];
    yield* mountDrive(session, mountOf([remote("a.md", "k1", "one", loads), remote("dir/b.md", "k2", "two", loads)]));
    writeFileSync(local("t1/project/a.md"), "unsaved edit");
    writeFileSync(local("t1/project/dir/b.md"), "unsaved edit");

    loads.length = 0;
    const next = yield* mountDrive(session, mountOf([remote("a.md", "k3", "newer", loads)]));
    expect(loads).toEqual(["a.md"]);
    expect(readFileSync(local("t1/project/a.md"), "utf8")).toBe("newer");
    expect(existsSync(local("t1/project/dir"))).toBe(false);
    expect(yield* next.changes).toEqual({ upserts: [], deletes: [] });
  }));

  it.effect("keeps edits and new files that an earlier turn never saved, and restores what it deleted", () => Effect.gen(function* () {
    const { session, local } = sandbox();
    const loads: string[] = [];
    const files = [remote("a.md", "k1", "one", loads), remote("b.md", "k2", "two", loads)];
    yield* mountDrive(session, mountOf(files));
    writeFileSync(local("t1/project/a.md"), "unsaved edit");
    unlinkSync(local("t1/project/b.md"));
    mkdirSync(local("t1/personal/notes"));
    writeFileSync(local("t1/personal/notes/new.md"), "unsaved file");

    loads.length = 0;
    for (const turn of ["next", "one after"]) {
      const drive = yield* mountDrive(session, mountOf(files));
      const { upserts, deletes } = yield* drive.changes;
      expect(upserts.map(({ scope, path, baseKey }) => [`${scope}/${path}`, baseKey]).sort(), turn).toEqual([
        ["personal/notes/new.md", undefined],
        ["project/a.md", "k1"],
      ]);
      expect(deletes, turn).toEqual([]);
    }
    expect(loads).toEqual(["b.md"]);
    expect(readFileSync(local("t1/project/a.md"), "utf8")).toBe("unsaved edit");
    expect(readFileSync(local("t1/personal/notes/new.md"), "utf8")).toBe("unsaved file");
  }));

  it.effect("never takes a half-restored file for an unsaved edit", () => Effect.gen(function* () {
    const { session, local } = sandbox();
    const a = remote("a.md", "k1", "the whole file", []);
    yield* mountDrive(session, mountOf([a]));
    unlinkSync(local("t1/project/a.md"));
    const dying = { ...a, load: Effect.suspend(() => {
      writeFileSync(local("t1/project/a.md"), "the wh");
      return Effect.fail(new DriveSyncError({ message: "the worker died" }));
    }) };
    yield* Effect.flip(mountDrive(session, mountOf([dying])));

    const drive = yield* mountDrive(session, mountOf([a]));
    expect(readFileSync(local("t1/project/a.md"), "utf8")).toBe("the whole file");
    expect(yield* drive.changes).toEqual({ upserts: [], deletes: [] });
  }));

  it.effect("keeps the first file ever written to an empty Drive", () => Effect.gen(function* () {
    const { session, local } = sandbox();
    yield* mountDrive(session, mountOf([]));
    writeFileSync(local("t1/personal/first.md"), "remember this");
    const drive = yield* mountDrive(session, mountOf([]));
    expect((yield* drive.changes).upserts.map((file) => file.path)).toEqual(["first.md"]);
  }));

  it.effect("drops an unsaved file whose path Drive now uses as a file or a folder", () => Effect.gen(function* () {
    const { session, local } = sandbox();
    yield* mountDrive(session, mountOf([]));
    mkdirSync(local("t1/project/notes"));
    writeFileSync(local("t1/project/notes/today.md"), "inside what is now a file");
    writeFileSync(local("t1/project/plans"), "named like what is now a folder");

    const drive = yield* mountDrive(session, mountOf([remote("notes", "k1", "a file", []), remote("plans/a.md", "k2", "a plan", [])]));
    expect(readFileSync(local("t1/project/notes"), "utf8")).toBe("a file");
    expect(readFileSync(local("t1/project/plans/a.md"), "utf8")).toBe("a plan");
    expect(yield* drive.changes).toEqual({ upserts: [], deletes: [] });
  }));
});

describe("the machine calls of a mount", () => {
  const stateOf = (local: (path: string) => string) => JSON.parse(readFileSync(local("t1/.state.json"), "utf8")) as unknown;

  it.effect("are one script while Drive is empty, also on a machine that never had one", () => Effect.gen(function* () {
    const { session, local, calls } = sandbox();
    for (const turn of ["first", "second"]) {
      calls.length = 0;
      const drive = yield* mountDrive(session, mountOf([]));
      expect(calls, turn).toEqual(["run"]);
      expect(yield* drive.changes).toEqual({ upserts: [], deletes: [] });
    }
    expect(existsSync(local("t1/personal"))).toBe(true);
    expect(existsSync(local("t1/project"))).toBe(true);

    writeFileSync(local("t1/project/new.md"), "new");
    const resumed = yield* attachDrive(session, mountOf([]));
    expect((yield* resumed.changes).upserts.map((file) => file.path)).toEqual(["new.md"]);
  }));

  it.effect("write the state only when a file was downloaded or left Drive", () => Effect.gen(function* () {
    const { session, local, calls } = sandbox();
    const a = remote("a.md", "k1", "one", []);
    const b = remote("b.md", "k2", "two", []);
    const saved = (key: string, text: string) => ({ key, sha256: sha256Hex(new TextEncoder().encode(text)) });

    yield* mountDrive(session, mountOf([a, b]));
    expect(calls).toEqual(["run", "run", "write a.md", "write b.md", "write .state.json"]);
    expect(stateOf(local)).toEqual({ "project/a.md": saved("k1", "one"), "project/b.md": saved("k2", "two") });

    calls.length = 0;
    yield* mountDrive(session, mountOf([a, b]));
    expect(calls).toEqual(["run"]);

    calls.length = 0;
    yield* mountDrive(session, mountOf([a]));
    expect(calls).toEqual(["run", "run", "write .state.json"]);
    expect(stateOf(local)).toEqual({ "project/a.md": saved("k1", "one") });

    calls.length = 0;
    yield* mountDrive(session, mountOf([remote("a.md", "k3", "three", [])]));
    expect(calls).toEqual(["run", "run", "write a.md", "write .state.json"]);
    expect(stateOf(local)).toEqual({ "project/a.md": saved("k3", "three") });

    unlinkSync(local("t1/project/a.md"));
    calls.length = 0;
    yield* mountDrive(session, mountOf([]));
    expect(calls).toEqual(["run", "write .state.json"]);
    expect(stateOf(local)).toEqual({});
  }));
});

describe("what the agent left on the machine", () => {
  const mounted = Effect.fnUntraced(function* (leftDrive: DriveMountFile[] = []) {
    const { session, local, calls } = sandbox();
    const loads: string[] = [];
    const files = [remote("a.md", "k1", "one", loads)];
    yield* mountDrive(session, mountOf([...files, ...leftDrive]));
    loads.length = 0;
    calls.length = 0;
    const state = readFileSync(local("t1/.state.json"), "utf8");
    return { session, local, calls, loads, files, state };
  });

  it.effect("cannot hide files that left Drive behind an odd file name", () => Effect.gen(function* () {
    const { session, local, loads, files } = yield* mounted([remote("left-over.md", "k2", "removed elsewhere", [])]);
    const odd = ["x--autopr-drive-state--", "line\nbreak.md", "3\tproject", "{}"];
    for (const name of odd) writeFileSync(local(`t1/personal/${name}`), "odd");

    const drive = yield* mountDrive(session, mountOf(files));
    expect(loads).toEqual([]);
    expect(existsSync(local("t1/project/left-over.md"))).toBe(false);
    expect((yield* drive.changes).upserts.map((file) => file.path).sort()).toEqual(["3\tproject", "x--autopr-drive-state--", "{}"]);
  }));

  it.effect("keeps a state file that was only reformatted", () => Effect.gen(function* () {
    const { session, local, calls, loads, files, state } = yield* mounted([remote("left-over.md", "k2", "removed elsewhere", [])]);
    writeFileSync(local("t1/.state.json"), `\n${JSON.stringify(JSON.parse(state), null, 2)}\r\n\n`);

    const drive = yield* mountDrive(session, mountOf(files));
    expect(loads).toEqual([]);
    expect(calls).toEqual(["run", "run", "write .state.json"]);
    expect(existsSync(local("t1/project/left-over.md"))).toBe(false);
    expect(yield* drive.changes).toEqual({ upserts: [], deletes: [] });
  }));

  it.effect("downloads Drive again when the state file is corrupt, whatever it contains", () => Effect.gen(function* () {
    const hash = "a".repeat(64);
    for (const corrupt of [
      () => "",
      () => "garbage",
      (state: string) => state.slice(0, -5),
      (state: string) => state.replace("a.md", "a\n.md"),
      (state: string) => `${state}\n--autopr-drive-state--\n--autopr-drive-hashes--\n`,
      (state: string) => `${state}\n9\tproject/fake.md\n--autopr-drive-hashes--\n${hash}  project/fake.md\n--autopr-drive-hashes--\n`,
    ]) {
      const { session, local, loads, files, state } = yield* mounted();
      const broken = corrupt(state);
      writeFileSync(local("t1/.state.json"), broken);
      writeFileSync(local("t1/project/a.md"), "unsaved edit");
      writeFileSync(local("t1/project/left-over.md"), "removed from Drive elsewhere");

      const drive = yield* mountDrive(session, mountOf(files));
      expect(loads, broken).toEqual(["a.md"]);
      expect(readFileSync(local("t1/project/a.md"), "utf8")).toBe("one");
      expect(existsSync(local("t1/project/left-over.md"))).toBe(false);
      expect(readFileSync(local("t1/.state.json"), "utf8")).toBe(state);
      expect(yield* drive.changes).toEqual({ upserts: [], deletes: [] });
    }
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
    expect([...parseDriveListing(`3\tproject/a b.md\n4\tother/x\n--autopr-drive-hashes--\n${hash}  project/a b.md\n${hash}  other/x\n`)])
      .toEqual([["project/a b.md", { sha256: hash, size: 3 }]]);
  });
});

