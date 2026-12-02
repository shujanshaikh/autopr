import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { harnessHomeCommand } from "./turn-machine";

describe("harnessHomeCommand", () => {
  it("points Claude Code and Codex in the home directory at the repository's instructions", () => {
    const home = mkdtempSync(join(tmpdir(), "harness-home-"));
    const repo = join(home, "widget's repo");
    mkdirSync(repo);
    writeFileSync(join(repo, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(home, "AGENTS.md"), "stale\n");

    expect(spawnSync("bash", ["-c", harnessHomeCommand(repo)], { env: { HOME: home } }).status).toBe(0);
    expect(readFileSync(join(home, "CLAUDE.md"), "utf8")).toBe(`@${repo}/AGENTS.md\n@${repo}/CLAUDE.md\n`);
    expect(readlinkSync(join(home, "AGENTS.md"))).toBe(join(repo, "AGENTS.md"));
  });
});
