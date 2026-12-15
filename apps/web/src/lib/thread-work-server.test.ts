import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { diffScript } from "./thread-work-server";

let root: string;
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, encoding: "utf8" });
const read = (path?: string) => execFileSync("bash", ["-c", diffScript("main", path)], { cwd: root, encoding: "utf8" });

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "thread-diff-"));
  git("init", "-q", "-b", "main");
  mkdirSync(join(root, "app/[id]"), { recursive: true });
  for (const [path, text] of [["a.ts", "one\n"], ["pnpm-lock.yaml", "lock 1\n"], ["app/[id]/page.ts", "old page\n"]] as const) writeFileSync(join(root, path), text);
  git("add", "-A");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(root, "a.ts"), "two\n");
  git("commit", "-qam", "work");
  writeFileSync(join(root, "pnpm-lock.yaml"), "lock 2\n");
  writeFileSync(join(root, "app/[id]/page.ts"), "new page\n");
  writeFileSync(join(root, "it's new.ts"), "brand new\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("diffScript", () => {
  it("shows committed, uncommitted and untracked work, and only names lock files", () => {
    const diff = read();
    for (const text of ["Untracked files:\nit's new.ts", "+two", "+new page", "+brand new", "pnpm-lock.yaml "]) expect(diff).toContain(text);
    expect(diff).not.toContain("+lock 2");
  });

  it("narrows to one path, brackets included, and shows a lock file asked for by name", () => {
    expect(read("pnpm-lock.yaml")).toContain("+lock 2");
    const page = read("app/[id]");
    expect(page).toContain("+new page");
    expect(page).not.toContain("+two");
    expect(read("it's new.ts")).toContain("+brand new");
    expect(read("missing").trim()).toBe("");
  });
});
