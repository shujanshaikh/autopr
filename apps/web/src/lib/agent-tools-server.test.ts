import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { Sandboxes, type SandboxSession } from "@autopr/agent/sandbox";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { AgentConvex } from "#/trigger/convex";

import { threadHistory, turnAgentTools, type TurnToolsContext } from "./agent-tools-server";

const context: TurnToolsContext = {
  grant: { threadId: "thread-1", assistantMessageId: "assistant-1", persistenceToken: "token" },
  projectId: "project-1",
  userId: "owner",
  session: { workDir: "/home/user/widget" } as SandboxSession,
  model: { model: "anthropic/test" },
  stopAt: 0,
  subAgents: true,
  saveDrive: Effect.succeed(true),
  onHelperUsage: () => undefined,
};

describe("turnAgentTools", () => {
  it("gives a thread its history, automations and helpers, and only a Pilot the crew tools", () => {
    const every = ["thread_read", "automation_create", "automation_list", "automation_pause", "automation_resume", "automation_delete"];
    const names = (tools: ReturnType<typeof turnAgentTools>) => tools.map((tool) => tool.name);
    expect(names(turnAgentTools(context))).toEqual([...every, "sub-agent"]);
    expect(names(turnAgentTools({ ...context, subAgents: false }))).toEqual(every);
    expect(names(turnAgentTools({ ...context, pilot: { name: "Pilot" } }))).toEqual(expect.arrayContaining(["crew_start", "crew_open_pr"]));
  });

  it("gives every tool an object schema with finite numbers, which the model APIs require", () => {
    for (const tool of turnAgentTools({ ...context, pilot: { name: "Pilot" } })) {
      expect(tool.inputSchema, tool.name).toMatchObject({ type: "object" });
      expect(JSON.stringify(tool.inputSchema), tool.name).not.toMatch(/"(NaN|-?Infinity)"/);
    }
  });

  it("reads a thread's history with the turn's own grant, and says so when the thread is out of reach", async () => {
    const asked: unknown[] = [];
    const history = { threadId: "main-1", title: "Widget", older: false, messages: [{ role: "user", parts: [{ type: "text", text: "Fix the login bug" }] }] };
    const convex = Layer.succeed(AgentConvex, AgentConvex.of({
      action: (_ref, args) => {
        asked.push(args);
        return Effect.succeed((args as { targetThreadId?: string }).targetThreadId === "elsewhere" ? null : history) as never;
      },
    }));
    const read = (input: unknown) => Effect.runPromise(turnAgentTools(context)[0]!.call(input).pipe(
      Effect.provide(Layer.merge(convex, Layer.mock(Sandboxes)({}))),
    ));

    expect(await read({ threadId: "main-1", messages: 5, skip: 2 })).toContain('Thread "Widget" (main-1): showing 1 messages that end 2 before the latest');
    expect(await read({ threadId: "main-1" })).toContain("Fix the login bug");
    expect(await read({ threadId: "elsewhere" })).toContain("There is no thread elsewhere");
    expect(asked[0]).toEqual({ threadId: "thread-1", assistantMessageId: "assistant-1", persistenceToken: "token", targetThreadId: "main-1", limit: 5, skip: 2 });
  });

  it("says how to page back when older messages remain", () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({
      messageId: `m${index}`, role: index % 2 ? "assistant" : "user", parts: [{ type: "text", text: `message ${index}` }],
    })) as never;
    const latest = threadHistory("Thread", rows, 0, true);
    expect(latest).toContain("showing 10 messages that end 0 before the latest");
    expect(latest).toContain("message 9");
    expect(latest).toContain("call thread_read with skip 10");
    expect(threadHistory("Thread", rows, 20, false)).not.toContain("Older messages remain");
    expect(threadHistory("Thread", rows, 195, true)).toContain("thread_read reaches only 200 messages back");
  });
});
