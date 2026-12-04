import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { llmRouteCommand, routedClaudeSettings } from "./llm-route";
import { autoprMcpCommand } from "./turn-machine";

const URL = "https://autopr.test/api/llm";

function machine(config?: string) {
  const home = mkdtempSync(join(tmpdir(), "harness-llm-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(join(home, ".codex"));
  if (config !== undefined) writeFileSync(join(home, ".codex", "config.toml"), config);
  const bash = (command: string) => spawnSync("bash", ["-c", command], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
  return { home, bash, config: () => readFileSync(join(home, ".codex", "config.toml"), "utf8") };
}

describe("llmRouteCommand", () => {
  it("makes Autopr's proxy Codex's model provider, ahead of every table, with the machine's token as its key", () => {
    const { home, bash, config } = machine('model = "gpt-5"\n  model_provider = "openai"\n\n  [profiles.work]\n  model_provider = "azure"\n\n[mcp_servers.computer]\ncommand = "x"\n');
    writeFileSync(join(home, ".codex", "auth.json"), '{"OPENAI_API_KEY":"sk-real"}');

    const first = bash(llmRouteCommand(URL));

    expect(first.status).toBe(0);
    const [token] = first.stdout.split("\n");
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const tokenFile = join(home, ".config", "autopr", "llm-token");
    expect(readFileSync(tokenFile, "utf8")).toBe(token);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(existsSync(join(home, ".codex", "auth.json"))).toBe(false);
    const written = config();
    expect(written.slice(0, written.indexOf("["))).toContain('model_provider = "autopr"');
    expect(written.match(/^\s*model_provider\s*=/gm)).toHaveLength(2);
    expect(written).toContain('  [profiles.work]\n  model_provider = "azure"');
    expect(written).toContain('model = "gpt-5"');
    expect(written).toContain("[mcp_servers.computer]");
    expect(written).toContain([
      "[model_providers.autopr]",
      'name = "Autopr"',
      'base_url = "https://autopr.test/api/llm/openai/v1"',
      'wire_api = "responses"',
      "",
      "[model_providers.autopr.auth]",
      'command = "cat"',
      `args = ["${tokenFile}"]`,
    ].join("\n"));
  });

  it("leaves a machine that is already routed untouched and keeps its token", () => {
    const { bash, config } = machine();
    const first = bash(llmRouteCommand(URL));
    const routed = config();

    const second = bash(llmRouteCommand(URL));

    expect(second.stdout).toBe(first.stdout);
    expect(config()).toBe(routed);
  });

  it("gives turns that start together on a new machine the same token and one provider", async () => {
    const { home, config } = machine();
    const tokens = await Promise.all(Array.from({ length: 12 }, () => new Promise<string>((resolve) => {
      const child = spawn("bash", ["-c", llmRouteCommand(URL)], { env: { HOME: home, PATH: "/usr/bin:/bin" } });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => void (stdout += chunk.toString()));
      child.on("close", () => resolve(stdout.split("\n")[0] ?? ""));
    })));

    expect(new Set(tokens)).toEqual(new Set([readFileSync(join(home, ".config", "autopr", "llm-token"), "utf8")]));
    expect(config().match(/\[model_providers\.autopr\]/g)).toHaveLength(1);
    expect(config().match(/^model_provider\s*=/gm)).toHaveLength(1);
  });

  it("re-routes once when the proxy's address changes, and survives Autopr's MCP registration", () => {
    const { bash, config } = machine();
    bash(llmRouteCommand("https://old.test/api/llm"));
    expect(bash(autoprMcpCommand("https://autopr.test/api/mcp")).status).toBe(0);

    expect(bash(llmRouteCommand(URL)).status).toBe(0);

    const written = config();
    expect(written).not.toContain("old.test");
    expect(written.match(/\[model_providers\.autopr\]/g)).toHaveLength(1);
    expect(written.match(/^model_provider\s*=/gm)).toHaveLength(1);
    expect(written).toContain("[mcp_servers.autopr]");
  });

  it("prints Claude Code's settings after the token", () => {
    const { home, bash } = machine();
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), '{"model":"opus"}\n');

    const [, ...settings] = bash(llmRouteCommand(URL)).stdout.split("\n");

    expect(settings.join("\n")).toBe('{"model":"opus"}\n');
  });
});

describe("routedClaudeSettings", () => {
  const token = "a".repeat(64);
  const env = { ANTHROPIC_BASE_URL: "https://autopr.test/api/llm/anthropic", ANTHROPIC_API_KEY: token };

  it("adds the proxy and the machine's token to the settings Claude Code already has", () => {
    const routed = routedClaudeSettings('{"model":"opus","env":{"FOO":"1","ANTHROPIC_AUTH_TOKEN":"bearer"}}', URL, token);
    expect(JSON.parse(routed!)).toEqual({ model: "opus", env: { FOO: "1", ...env } });
  });

  it("starts from nothing when there are no settings or they are not JSON", () => {
    expect(JSON.parse(routedClaudeSettings("", URL, token)!)).toEqual({ env });
    expect(JSON.parse(routedClaudeSettings("{oops", URL, token)!)).toEqual({ env });
  });

  it("reports nothing to write once the settings are routed", () => {
    const routed = routedClaudeSettings("", URL, token)!;
    expect(routedClaudeSettings(routed, URL, token)).toBeUndefined();
  });
});
