import { tool } from "ai";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

const mocks = vi.hoisted(() => ({ getSandboxContext: vi.fn() }));

vi.mock("./sandbox", () => ({ getSandboxContext: mocks.getSandboxContext }));

import { prepareAgentRun } from "./agent-run";

const WORK_DIR = "/home/daytona/repo";

/** A sandbox whose `run` serves the instruction-file reads from `files`. */
function sandboxWith(files: Record<string, string>, run?: () => Promise<unknown>) {
  return {
    provider: "daytona",
    workDir: WORK_DIR,
    sandbox: {
      id: "sandbox-1",
      runtime: { name: "autopr-test", snapshot: "autopr-cua" },
      run: vi.fn(run ?? (async (command: string) => {
        const path = /wc -c < '(.*?)'/.exec(command)?.[1] ?? "";
        const cap = Number(/head -c (\d+)/.exec(command)?.[1]);
        const text = files[path];
        if (text === undefined) return { exitCode: 43, stdout: "", stderr: "", output: "", timedOut: false };
        const bytes = Buffer.from(text);
        return {
          exitCode: 0,
          stdout: `${bytes.length}\n${bytes.subarray(0, cap).toString("base64")}`,
          stderr: "",
          output: "",
          timedOut: false,
        };
      })),
    },
  };
}

const tools = { run: tool({ inputSchema: z.object({}) }), read_file: tool({ inputSchema: z.object({}) }) };
const prompt = {
  modelId: "gpt-5.5",
  modelProviderName: "ChatGPT / Codex subscription",
  appendSystemPrompt: "Stable policy.",
  runContext: "Thread ID: thread-1",
};

describe("prepareAgentRun", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("puts project instructions and per-run facts in the setup context, not the system prompt", async () => {
    mocks.getSandboxContext.mockResolvedValue(sandboxWith({ [`${WORK_DIR}/AGENTS.md`]: "Use pnpm." }));

    const run = await prepareAgentRun({ provider: "daytona", cacheKey: "thread-1", workDir: WORK_DIR }, tools, prompt);

    expect(run.sandbox).toEqual({ cacheKey: "thread-1", provider: "daytona", sandboxId: "sandbox-1", workDir: WORK_DIR });
    expect(run.setupContext).toContain("Use pnpm.");
    expect(run.setupContext).toContain('path="AGENTS.md"');
    expect(run.setupContext).toContain("Sandbox ID: sandbox-1");
    expect(run.setupContext).toContain("Thread ID: thread-1");
    expect(run.instructions).not.toMatch(/sandbox-1|thread-1|Use pnpm/);
    expect(run.instructions).toContain("- read_file: ");
    expect(mocks.getSandboxContext).toHaveBeenCalledOnce();
  });

  it("prefers AGENTS.override.md and marks a file cut at the byte limit", async () => {
    mocks.getSandboxContext.mockResolvedValue(sandboxWith({
      [`${WORK_DIR}/AGENTS.override.md`]: `Override.${"x".repeat(40_000)}`,
      [`${WORK_DIR}/AGENTS.md`]: "Base.",
    }));

    const run = await prepareAgentRun({ provider: "daytona", workDir: WORK_DIR }, tools, prompt);

    expect(run.setupContext).toContain('path="AGENTS.override.md"');
    expect(run.setupContext).not.toContain("Base.");
    expect(run.setupContext).toContain("[Instruction file truncated by harness byte limit.]");
  });

  it("runs without project context when the repository has no instructions", async () => {
    mocks.getSandboxContext.mockResolvedValue(sandboxWith({}));

    const run = await prepareAgentRun({ provider: "daytona", workDir: WORK_DIR }, tools, prompt);

    expect(run.setupContext).not.toContain("<project_context");
  });

  it("fails instead of dropping instructions it could not read", async () => {
    mocks.getSandboxContext.mockResolvedValue(sandboxWith({}, async () => ({
      exitCode: 1, stdout: "", stderr: "sandbox unavailable", output: "", timedOut: false,
    })));

    await expect(prepareAgentRun({ provider: "daytona", workDir: WORK_DIR }, tools, prompt)).rejects.toThrow("sandbox unavailable");
  });
});
