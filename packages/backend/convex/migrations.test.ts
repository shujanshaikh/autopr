import { describe, expect, it } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { dropVendorHarnessState } from "./migrations";

async function runToEnd(seed: Parameters<typeof fakeDb>[0]) {
  const { db, rows } = fakeDb(seed);
  const queue: Array<Record<string, unknown>> = [{}];
  const ctx = { db, scheduler: { runAfter: async (_delay: number, _ref: unknown, args: Record<string, unknown>) => void queue.push(args) } };
  let calls = 0;
  for (let args = queue.shift(); args; args = queue.shift()) {
    await handlerOf(dropVendorHarnessState)(ctx, args);
    calls += 1;
  }
  return { rows, calls };
}

const stripped = (row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).filter(([key, value]) => !key.startsWith("_") && value !== undefined));

describe("dropVendorHarnessState", () => {
  it("clears what the vendor harnesses stored and every model choice that names a provider Autopr no longer has", async () => {
    const { rows } = await runToEnd({
      threads: [
        {
          threadId: "vendor", agentProvider: "claude-code", agentModel: "sonnet", agentReasoningEffort: "high",
          harnessEnvHash: "hash", mcpTokenHash: "token", conversationId: "c-1", conversationKey: "claude-code@m-1",
          harnessPrompt: { promptId: "p-1", assistantMessageId: "a-1", runId: "r-1" },
          agentSettings: { subAgentsEnabled: true, model: { provider: "codex", modelId: "gpt-5.5" }, planningModel: { provider: "xai", modelId: "grok-4" } },
        },
        { threadId: "current", agentProvider: "anthropic", agentModel: "sonnet", agentReasoningEffort: "ultra", agentSettings: { subAgentsEnabled: false } },
      ],
      projects: [
        { projectId: "p-old", agentSettings: { subAgentsEnabled: true, model: { provider: "openai-codex", modelId: "gpt-5" } } },
        { projectId: "p-new", agentSettings: { subAgentsEnabled: true, model: { provider: "openai", modelId: "gpt-5.6-terra", reasoningEffort: "ultra" } } },
      ],
      agentRunMetrics: [
        { assistantMessageId: "m-old", provider: "claude-code", modelId: "sonnet" },
        { assistantMessageId: "m-new", provider: "anthropic", modelId: "sonnet", reasoningEffort: "ultra" },
      ],
      userSettings: [{ authorId: "owner", favoriteModelKeys: ["claude-code:sonnet", "openai:gpt-5.6-terra", "codex:gpt-5.5"] }],
    });

    expect(rows("threads").map(stripped)).toEqual([
      { threadId: "vendor", agentSettings: { subAgentsEnabled: true } },
      { threadId: "current", agentProvider: "anthropic", agentModel: "sonnet", agentSettings: { subAgentsEnabled: false } },
    ]);
    expect(rows("projects").map(stripped)).toEqual([
      { projectId: "p-old", agentSettings: { subAgentsEnabled: true } },
      { projectId: "p-new", agentSettings: { subAgentsEnabled: true, model: { provider: "openai", modelId: "gpt-5.6-terra" } } },
    ]);
    expect(rows("agentRunMetrics").map(stripped)).toEqual([{ assistantMessageId: "m-new", provider: "anthropic", modelId: "sonnet" }]);
    expect(rows("userSettings").map(stripped)).toEqual([{ authorId: "owner", favoriteModelKeys: ["openai:gpt-5.6-terra"] }]);
  });

  it("walks every table a page at a time and leaves current rows untouched", async () => {
    const threads = Array.from({ length: 250 }, (_, index) => ({ threadId: `t-${index}`, agentProvider: "openai", agentModel: "gpt-5.6-terra" }));
    const { rows, calls } = await runToEnd({ threads });
    expect(calls).toBe(6);
    expect(rows("threads").map(stripped)).toEqual(threads);
  });
});
