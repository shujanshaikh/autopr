import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({ convex: undefined as unknown, startTurn: undefined as unknown, triggered: [] as unknown[] }));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@trigger.dev/sdk", () => ({
  tasks: { trigger: async (_id: string, _payload: unknown, options: unknown) => void fakes.triggered.push(options) },
}));
vi.mock("#/lib/server-runtime", () => ({ ServerRuntime: {} }));
vi.mock("#/lib/pilot-server", () => ({ REPORTED_MESSAGES: 4, failureMessage: (_error: unknown, fallback: string) => fallback }));
vi.mock("#/lib/autopilot-server", async () => {
  const { Effect } = await import("effect");
  const { ConvexServer } = await import("#/lib/convex-server");
  return { asOwner: () => (effect: never) => Effect.provideService(effect, ConvexServer, fakes.convex as never) };
});
vi.mock("#/lib/agent-turn-start-server", () => ({
  startThreadAgentTurn: (...args: unknown[]) => (fakes.startTurn as (...args: unknown[]) => unknown)(...args),
}));
vi.mock("#/lib/thread-work-server", () => ({}));

import { fakeDb, handlerOf } from "@autopr/backend/convex/lib/fakeDb.test-helper";
import { createTurn } from "@autopr/backend/convex/messages";
import { pendingReports, restoreReports } from "@autopr/backend/convex/subagents";
import { markRunFinished, markRunStarted } from "@autopr/backend/convex/threads";
import { describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Fiber } from "effect";

import { ApiError } from "./api-route-server";
import { runSubagentWake } from "./subagent-server";

const owned = { projectId: "p1", authorId: "owner" };
const child = (path: string) => ({
  ...owned, threadId: `child-${path}`, title: `Child ${path}`, createdAt: Number(path), updatedAt: 1,
  subagent: { parentThreadId: "parent", path, prompt: "Go", placement: "shared", machineThreadId: "parent", startedAt: 1, rest: "done", reportAt: 100 },
});

function harness(paths: string[]) {
  const { db, rows } = fakeDb({ projects: [owned], threads: [{ ...owned, threadId: "parent", title: "Parent", createdAt: 0, updatedAt: 1 }, ...paths.map(child)] });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  const answers: Record<string, (args: never) => unknown> = {
    "subagents:pendingReports": (args) => handlerOf(pendingReports)(ctx, args),
    "subagents:restoreReports": (args) => handlerOf(restoreReports)(ctx, args),
    "messages:listRecent": () => [],
  };
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: never) =>
    Effect.promise(async () => structuredClone(await answers[getFunctionName(ref)]!(args)));
  fakes.convex = { query: call, mutation: call, action: call };
  fakes.triggered.length = 0;
  const arrivals: Array<() => void> = [];
  let turns = 0;
  fakes.startTurn = (params: { threadId: string }, { message }: { message: { id: string; parts: unknown[]; metadata: unknown } }) => Effect.tryPromise({
    try: async () => {
      await new Promise<void>((resolve) => arrivals.push(resolve));
      const assistantMessageId = `assistant-${message.id}`;
      await handlerOf(createTurn)(ctx, {
        ...params, projectId: "p1", assistantMessageId,
        userMessage: { messageId: message.id, parts: message.parts, metadata: message.metadata },
      });
      turns += 1;
      await handlerOf(markRunStarted)(ctx, { ...params, runId: `run-${turns}`, assistantMessageId });
    },
    catch: (cause) => new ApiError({ status: 409, code: (cause as { data: { code: string } }).data.code, message: "refused" }),
  });
  const prepared = (count: number) => Effect.promise(() => vi.waitFor(() => expect(arrivals).toHaveLength(count)));
  return {
    rows,
    arrivals,
    prepared,
    turns: () => turns,
    waiting: () => rows("threads").filter((row) => (row.subagent as { reportAt?: number } | undefined)?.reportAt !== undefined).map((row) => row.threadId),
    endTurn: () => Effect.promise(async () => handlerOf(markRunFinished)(ctx, { threadId: "parent", runId: `run-${turns}` })),
  };
}

const wake = Effect.suspend(() =>
  Effect.forkChild(runSubagentWake({ threadId: "parent", authorId: "owner" }) as Effect.Effect<void, unknown>));

describe("runSubagentWake", () => {
  it.live.each([
    { parent: "is still working", ends: false },
    { parent: "already finished that turn", ends: true },
  ])("starts one turn for an immediate and a delayed wake that overlap, when the parent $parent", ({ ends }) => Effect.gen(function* () {
    const test = harness(["1", "2"]);
    const immediate = yield* wake;
    yield* test.prepared(1);
    const delayed = yield* wake;
    yield* test.prepared(2);
    test.arrivals[0]!();
    yield* Fiber.join(immediate);
    if (ends) yield* test.endTurn();
    test.arrivals[1]!();
    yield* Fiber.join(delayed);

    expect(test.turns()).toBe(1);
    expect(test.rows("messages").filter((row) => row.role === "user")).toMatchObject([
      { metadata: { subagent: { reports: [{ threadId: "child-1" }, { threadId: "child-2" }] } } },
    ]);
    expect(test.waiting()).toEqual([]);
    expect(fakes.triggered).toEqual([]);
  }));

  it.live("comes back only after two minutes when a Git operation refuses the turn", () => Effect.gen(function* () {
    const test = harness(["1"]);
    test.rows("threads")[0]!.gitLease = { operationId: "publish", action: "commit_push", startedAt: Date.now() };
    const early = yield* wake;
    yield* test.prepared(1);
    test.arrivals[0]!();
    yield* Fiber.join(early);
    expect(test.turns()).toBe(0);
    expect(test.waiting()).toEqual(["child-1"]);
    expect(fakes.triggered).toEqual([{ concurrencyKey: "parent", delay: "2m" }]);
  }));

  it.live("keeps a report that lands between two overlapping wakes for the parent's next turn", () => Effect.gen(function* () {
    const test = harness(["1", "2"]);
    const second = test.rows("threads").find((row) => row.threadId === "child-2")!;
    const reported = second.subagent;
    second.subagent = { ...reported as object, reportAt: undefined };
    const delayed = yield* wake;
    yield* test.prepared(1);
    second.subagent = reported;
    const immediate = yield* wake;
    yield* test.prepared(2);
    test.arrivals[0]!();
    yield* Fiber.join(delayed);
    test.arrivals[1]!();
    yield* Fiber.join(immediate);
    expect(test.turns()).toBe(1);
    expect(test.waiting()).toEqual(["child-2"]);

    yield* test.endTurn();
    const next = yield* wake;
    yield* test.prepared(3);
    test.arrivals[2]!();
    yield* Fiber.join(next);
    expect(test.turns()).toBe(2);
    expect(test.waiting()).toEqual([]);
  }));
});
