import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";

import { threadHistory, threadMcpTools } from "./mcp-tools-server";

const thread = {
  threadId: "thread-1", projectId: "project-1", authorId: "owner", title: "Widget",
  sandboxId: "machine-1", worktreePath: "/home/user/widget", pilot: false, subAgentsEnabled: true,
};

describe("threadMcpTools", () => {
  it("gives every thread its history and delegation, and only a Pilot its crew", () => {
    expect(threadMcpTools(thread).map((tool) => tool.name)).toEqual(["thread_read", "delegate_task", "task_wait"]);
    expect(threadMcpTools({ ...thread, subAgentsEnabled: false }).map((tool) => tool.name)).toEqual(["thread_read"]);
    expect(threadMcpTools({ ...thread, pilot: true }).map((tool) => tool.name)).toEqual([
      "thread_read", "delegate_task", "task_wait",
      "crew_list", "crew_start", "crew_message", "crew_read", "crew_add", "crew_release", "crew_open_pr",
    ]);
  });

  it("gives every tool an object schema with finite numbers, which Claude Code requires", () => {
    for (const tool of threadMcpTools({ ...thread, pilot: true })) {
      expect(tool.inputSchema, tool.name).toMatchObject({ type: "object" });
      expect(JSON.stringify(tool.inputSchema), tool.name).not.toMatch(/"(NaN|-?Infinity)"/);
    }
  });

  it.effect("refuses a task ID the server did not sign for this thread", () => Effect.gen(function* () {
    vi.stubEnv("AUTOPR_SERVER_JWT_PRIVATE_KEY", "server-secret");
    const wait = threadMcpTools(thread).find((tool) => tool.name === "task_wait")!;
    const forged = `${Buffer.from(JSON.stringify({ sandboxId: "someone-else", promptId: "p" })).toString("base64url")}.bad`;
    expect(yield* wait.call({ taskId: forged })).toBe("That is not a task ID from this machine.");
    vi.unstubAllEnvs();
  }));

  it.effect("cannot check tasks without a server signing key", () => Effect.gen(function* () {
    vi.stubEnv("AUTOPR_SERVER_JWT_PRIVATE_KEY", "");
    const wait = threadMcpTools(thread).find((tool) => tool.name === "task_wait")!;
    const failure = yield* Effect.flip(wait.call({ taskId: "anything.sig" }));
    expect(failure).toMatchObject({ message: expect.stringContaining("AUTOPR_SERVER_JWT_PRIVATE_KEY") });
    vi.unstubAllEnvs();
  }));

  it("pages back through a long thread's history", () => {
    const rows = Array.from({ length: 30 }, (_, index) => ({
      messageId: `m${index}`, role: index % 2 ? "assistant" : "user", parts: [{ type: "text", text: `message ${index}` }],
    })) as never;
    const latest = threadHistory("Thread", rows, 10, 0);
    expect(latest).toContain("30 messages, showing 10 that end 0 before the latest");
    expect(latest).toContain("message 29");
    expect(latest).not.toContain("message 19\n");
    expect(latest).toContain("call thread_read with skip 10");
    const oldest = threadHistory("Thread", rows, 20, 20);
    expect(oldest).toContain("message 0");
    expect(oldest).toContain("message 9");
    expect(oldest).not.toContain("message 10");
    expect(oldest).not.toContain("older messages remain");
  });
});
