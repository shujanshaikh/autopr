import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";

import { threadMcpTools } from "./mcp-tools-server";

const thread = {
  threadId: "thread-1", projectId: "project-1", authorId: "owner", title: "Widget",
  sandboxId: "machine-1", worktreePath: "/home/user/widget", pilot: false, subAgentsEnabled: true,
};

describe("threadMcpTools", () => {
  it("gives every thread its history and delegation, and only a Pilot its crew", () => {
    expect(threadMcpTools(thread, "token").map((tool) => tool.name)).toEqual(["thread_read", "delegate_task", "task_wait"]);
    expect(threadMcpTools({ ...thread, subAgentsEnabled: false }, "token").map((tool) => tool.name)).toEqual(["thread_read"]);
    expect(threadMcpTools({ ...thread, pilot: true }, "token").map((tool) => tool.name)).toEqual([
      "thread_read", "delegate_task", "task_wait",
      "crew_list", "crew_start", "crew_message", "crew_read", "crew_add", "crew_release", "crew_open_pr",
    ]);
  });

  it.effect("refuses a task ID that another machine's token signed", () => Effect.gen(function* () {
    const wait = threadMcpTools(thread, "token-a").find((tool) => tool.name === "task_wait")!;
    const forged = `${Buffer.from(JSON.stringify({ sandboxId: "someone-else", promptId: "p" })).toString("base64url")}.bad`;
    expect(yield* wait.call({ taskId: forged })).toBe("That is not a task ID from this machine.");
  }));
});
