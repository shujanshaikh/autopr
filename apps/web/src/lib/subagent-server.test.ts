import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({
  convex: undefined as unknown,
  startTurn: undefined as unknown,
}));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/server-runtime", async () => {
  const { Effect } = await import("effect");
  return { ServerRuntime: { runPromise: (effect: never, options?: { signal?: AbortSignal }) => Effect.runPromise(effect, options) } };
});
vi.mock("#/lib/autopilot-server", async () => {
  const { Effect } = await import("effect");
  const { ConvexServer } = await import("#/lib/convex-server");
  return {
    asOwner: () => (effect: never) => Effect.provideService(effect, ConvexServer, fakes.convex as never),
  };
});
vi.mock("#/lib/agent-turn-start-server", () => ({
  startThreadAgentTurn: (...args: unknown[]) => (fakes.startTurn as (...args: unknown[]) => unknown)(...args),
}));
vi.mock("#/lib/thread-work-server", () => ({
  stopThreadTurn: vi.fn(),
  readThreadDiff: vi.fn(),
  shipThreadPullRequest: vi.fn(),
}));
vi.mock("#/lib/subagent-trigger", () => ({
  triggerSubagentWake: vi.fn(),
}));

import { describe, expect, it } from "@effect/vitest";
import type { SubagentSummary } from "@autopr/backend/convex/lib/subagent";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect } from "effect";
import { beforeEach } from "vite-plus/test";

import { ConvexCallError } from "./convex-server";
import { makeSubagentPort } from "./subagent-server";

type Call = { name: string; args: Record<string, unknown> };
type Turn = { params: { projectId: string; threadId: string }; message: { parts: Array<{ text: string }>; metadata: unknown } };

const summary = (overrides: Partial<SubagentSummary> = {}): SubagentSummary => ({
  threadId: "child-1",
  path: "1",
  title: "Write tests",
  status: "draft",
  placement: undefined,
  provider: "openai",
  model: "gpt-6.2-sol",
  sandboxId: undefined,
  baseBranch: undefined,
  branch: undefined,
  pushed: false,
  issue: undefined,
  subagents: 0,
  pullRequest: undefined,
  updatedAt: 1,
  reportAt: undefined,
  ...overrides,
});

function harness(answers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: Call[] = [];
  const turns: Turn[] = [];
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.suspend(() => {
    const name = getFunctionName(ref);
    calls.push({ name, args });
    const answer = answers[name];
    if (!answer) return Effect.die(new Error(`Unexpected Convex call ${name}`));
    return Effect.try({ try: () => answer(args), catch: (cause) => ConvexCallError.fromCause(cause) });
  });
  fakes.convex = { query: call, mutation: call, action: call };
  fakes.startTurn = (params: Turn["params"], input: { message: Turn["message"] }) => Effect.sync(() => {
    turns.push({ params, message: input.message });
    return { runId: "run-1", assistantMessageId: "assistant-1" };
  });
  return { calls, turns, names: () => calls.map((entry) => entry.name) };
}

const port = () => makeSubagentPort(
  { authorId: "owner" },
  { projectId: "p1", threadId: "parent", sandboxId: "machine-parent" },
);

beforeEach(() => {
  fakes.convex = undefined;
  fakes.startTurn = undefined;
});

describe("makeSubagentPort", () => {
  it.effect("starts a drafted subagent using the prompt returned by subagents.place", () => Effect.gen(function* () {
    let placed = false;
    const { turns, names } = harness({
      "subagents:list": () => [
        summary(placed ? { status: "working", placement: "shared" } : {}),
      ],
      "subagents:place": () => {
        placed = true;
        return { prompt: "Run the parser unit tests and fix failures." };
      },
    });

    const result = yield* port().start({ subagent: "1", placement: "shared" });

    expect(result).toContain("Started Subagent 1 \"Write tests\" on your machine (machine machine-parent).");
    expect(turns).toHaveLength(1);
    expect(turns[0]!.params).toEqual({ projectId: "p1", threadId: "child-1" });
    expect(turns[0]!.message.parts).toEqual([{ type: "text", text: "Run the parser unit tests and fix failures." }]);
    expect(names()).toEqual(["subagents:list", "subagents:place", "subagents:list"]);
  }));

  it.effect("reads a draft subagent's prompt via getDraftPrompt and skips it for started subagents", () => Effect.gen(function* () {
    const draftHarness = harness({
      "subagents:list": () => [summary({ status: "draft" })],
      "subagents:getDraftPrompt": ({ threadId }) => threadId === "child-1" ? "Draft instructions here." : null,
    });

    const draftText = yield* port().read({ subagent: "1", messages: 5 });
    expect(draftText).toContain("Subagent 1 \"Write tests\" | draft");
    expect(draftText).toContain("Draft prompt:\nDraft instructions here.");
    expect(draftHarness.names()).toEqual(["subagents:list", "subagents:getDraftPrompt"]);

    const activeHarness = harness({
      "subagents:list": () => [summary({ status: "working", placement: "shared" })],
      "messages:listRecent": () => [{ role: "assistant", createdAt: 2, parts: [{ type: "text", text: "All green." }] }],
    });

    const activeText = yield* port().read({ subagent: "1", messages: 5 });
    expect(activeText).toContain("All green.");
    expect(activeHarness.names()).toEqual(["subagents:list", "messages:listRecent"]);
  }));

  it.effect("falls back to messages if a draft starts before getDraftPrompt runs", () => Effect.gen(function* () {
    const { names } = harness({
      "subagents:list": () => [summary({ status: "draft" })],
      "subagents:getDraftPrompt": () => null,
      "messages:listRecent": () => [{ role: "assistant", createdAt: 2, parts: [{ type: "text", text: "Started already." }] }],
    });

    const text = yield* port().read({ subagent: "1", messages: 5 });
    expect(text).toContain("Started already.");
    expect(names()).toEqual(["subagents:list", "subagents:getDraftPrompt", "messages:listRecent"]);
  }));
});
