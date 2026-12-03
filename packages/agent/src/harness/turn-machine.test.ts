import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { autoprMcpCommand, FORGET_AUTOPR_MCP_COMMAND, harnessHomeCommand } from "./turn-machine";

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

describe("autoprMcpCommand", () => {
  it("registers one autopr server in Claude Code and Codex and keeps the machine's token stable", () => {
    const home = mkdtempSync(join(tmpdir(), "harness-mcp-"));
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "$@" >> "${home}/claude.log"\n`, { mode: 0o755 });
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "config.toml"), "[mcp_servers.computer]\ncommand = \"x\"\n");
    const run = () => spawnSync("bash", ["-c", autoprMcpCommand("https://autopr.test/api/mcp")], {
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      encoding: "utf8",
    });

    const first = run();
    const second = run();
    expect(first.status).toBe(0);
    expect(first.stdout).toMatch(/^[0-9a-f]{64}$/);
    expect(second.stdout).toBe(first.stdout);
    const config = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(config.match(/\[mcp_servers\.autopr\]/g)).toHaveLength(1);
    expect(config).toContain("[mcp_servers.computer]");
    expect(config).toContain(`url = "https://autopr.test/api/mcp"\nhttp_headers = { Authorization = "Bearer ${first.stdout}" }`);
    expect(readFileSync(join(home, "claude.log"), "utf8")).toContain(
      `mcp add --scope user --transport http autopr https://autopr.test/api/mcp --header Authorization: Bearer ${first.stdout}`,
    );

    expect(spawnSync("bash", ["-c", FORGET_AUTOPR_MCP_COMMAND], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } }).status).toBe(0);
    expect(existsSync(join(home, ".config", "autopr", "mcp-token"))).toBe(false);
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).not.toContain("autopr");
    expect(readFileSync(join(home, "claude.log"), "utf8").trim().split("\n").at(-1)).toBe("mcp remove --scope user autopr");
  });
});
