import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({ convex: undefined as unknown, startTurn: undefined as unknown }));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/server-runtime", async () => {
  const { Effect } = await import("effect");
  return { ServerRuntime: { runPromise: (effect: never) => Effect.runPromise(effect) } };
});
vi.mock("#/lib/autopilot-server", async () => {
  const { Effect } = await import("effect");
  const { ConvexServer } = await import("#/lib/convex-server");
  return { asOwner: () => (effect: never) => Effect.provideService(effect, ConvexServer, fakes.convex as never) };
});
vi.mock("#/lib/agent-turn-start-server", () => ({
  startThreadAgentTurn: (...args: unknown[]) => (fakes.startTurn as (...args: unknown[]) => unknown)(...args),
}));
vi.mock("#/lib/pilot-trigger", () => ({ triggerPilotWake: async () => {} }));
vi.mock("#/lib/thread-git-workflow-server", () => ({ runThreadGitWorkflow: vi.fn() }));
vi.mock("#/lib/sandbox-git-server", () => ({ openSandboxRepo: vi.fn() }));

import { fakeDb, handlerOf } from "@autopr/backend/convex/lib/fakeDb.test-helper";
import { createTurn } from "@autopr/backend/convex/messages";
import * as pilots from "@autopr/backend/convex/pilots";
import * as threads from "@autopr/backend/convex/threads";
import { describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Effect, Predicate } from "effect";

import { ApiError } from "./api-route-server";
import { ConvexCallError } from "./convex-server";
import { makeCrewPort, runPilotWake } from "./pilot-server";

type Row = Record<string, unknown>;

function world() {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "p1", authorId: "owner", repoFullName: "acme/app", sandboxStatus: "ready", defaultBranch: "main" }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  const real: Record<string, unknown> = {
    "pilots:startCrewThread": pilots.startCrewThread,
    "pilots:crewMember": pilots.crewMember,
    "pilots:roster": pilots.roster,
    "pilots:pendingReports": pilots.pendingReports,
    "threads:get": threads.get,
    "threads:recordAgentRunIssue": threads.recordAgentRunIssue,
  };
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Row) => Effect.tryPromise({
    try: async () => {
      const name = getFunctionName(ref);
      if (name === "messages:listRecent") return rows("messages").filter((message) => message.threadId === args.threadId).slice(-Number(args.limit));
      const registered = real[name];
      if (!registered) throw new Error(`Unexpected Convex call ${name}`);
      return await handlerOf(registered as never)(ctx, args as never);
    },
    catch: (cause) => ConvexCallError.fromCause(cause),
  });
  fakes.convex = { query: call, mutation: call, action: call };

  const runs = new Map<string, { runId: string; assistantMessageId: string }>();
  let turnCount = 0;
  fakes.startTurn = (params: { projectId: string; threadId: string }, input: { message: { id: string; parts: unknown[]; metadata?: unknown } }) =>
    Effect.tryPromise({
      try: async () => {
        turnCount += 1;
        const turn = { runId: `run-${turnCount}`, assistantMessageId: `assistant-${turnCount}` };
        await handlerOf(createTurn)(ctx, {
          projectId: params.projectId,
          threadId: params.threadId,
          userMessage: { messageId: input.message.id, parts: input.message.parts, metadata: input.message.metadata },
          assistantMessageId: turn.assistantMessageId,
        });
        await handlerOf(threads.markRunStarted)(ctx, { threadId: params.threadId, ...turn });
        runs.set(params.threadId, turn);
        return turn;
      },
      catch: (cause) => cause instanceof ConvexError && Predicate.hasProperty(cause.data, "code") && Predicate.isString(cause.data.code)
        ? new ApiError({ status: 409, code: cause.data.code, message: cause.data.code })
        : cause,
    });

  const thread = (threadId: string) => rows("threads").find((row) => row.threadId === threadId)!;
  const messagesOf = (threadId: string) => rows("messages").filter((row) => row.threadId === threadId);
  return {
    ctx,
    thread,
    messagesOf,
    crewIds: (pilotId: string) => rows("threads").filter((row) => row.pilotThreadId === pilotId).map((row) => String(row.threadId)),
    finishTurn: async (threadId: string, reply: string) => {
      const turn = runs.get(threadId)!;
      const assistant = rows("messages").find((row) => row.messageId === turn.assistantMessageId)!;
      await db.patch(String(assistant._id), { parts: [{ type: "text", text: reply }] });
      await handlerOf(threads.markRunFinished)(ctx, { threadId, runId: turn.runId });
    },
  };
}

const text = (message: Row) => (message.parts as Array<{ text?: string }>).map((part) => part.text ?? "").join("");
const wakePilot = (pilotThreadId: string) => runPilotWake({ pilotThreadId, authorId: "owner" }) as Effect.Effect<void, unknown>;

describe("a Pilot and its crew, end to end over the real Convex functions", () => {
  it.effect("starts a crew thread, hears its report once, waits while busy, and stops when archived", () => Effect.gen(function* () {
    const { ctx, thread, messagesOf, crewIds, finishTurn } = world();
    const pilotId = String(yield* Effect.promise(async () => handlerOf(pilots.create)(ctx, { projectId: "p1", name: "Mobile" })));
    const port = makeCrewPort({ authorId: "owner" }, { projectId: "p1", threadId: pilotId, name: "Mobile" }, Effect.succeed(true));

    expect(yield* port.start({ title: "Fix login", prompt: "Fix the OAuth redirect loop." })).toContain("Started crew thread");
    const [crewId] = crewIds(pilotId);
    expect(thread(crewId!)).toMatchObject({ title: "Fix login", worktreeStatus: "pending", run: { status: "running" } });
    expect(messagesOf(crewId!)[0]).toMatchObject({ role: "user", metadata: { pilot: { kind: "from_pilot", name: "Mobile" } } });
    expect(yield* Effect.flip(port.message({ threadId: crewId!, message: "Also add a test.", interrupt: false }))).toMatchObject({
      message: expect.stringContaining("still working"),
    });

    yield* Effect.promise(() => finishTurn(crewId!, "Redirect fixed; tests pass."));
    yield* wakePilot(pilotId);
    const [report] = messagesOf(pilotId);
    expect(report).toMatchObject({ role: "user", metadata: { pilot: { kind: "crew_report" } } });
    expect(text(report!)).toContain("**Fix login**");
    expect(text(report!)).toContain("Redirect fixed; tests pass.");
    expect(thread(crewId!).crewReportAt).toBeUndefined();
    expect(thread(pilotId)).toMatchObject({ run: { status: "running" }, pilot: { automaticTurns: 1 } });

    yield* wakePilot(pilotId);
    expect(messagesOf(pilotId).filter((message) => message.role === "user")).toHaveLength(1);

    expect(yield* port.message({ threadId: crewId!, message: "Also add a test.", interrupt: false })).toContain("Sent to");
    yield* Effect.promise(() => finishTurn(crewId!, "Added the regression test."));
    yield* wakePilot(pilotId);
    expect(messagesOf(pilotId).filter((message) => message.role === "user")).toHaveLength(1);
    expect(thread(crewId!).crewReportAt).toEqual(expect.any(Number));

    yield* Effect.promise(() => finishTurn(pilotId, "Opened the PR."));
    yield* wakePilot(pilotId);
    const reports = messagesOf(pilotId).filter((message) => message.role === "user");
    expect(reports).toHaveLength(2);
    expect(text(reports[1]!)).toContain("Added the regression test.");
    expect(thread(pilotId).pilot).toMatchObject({ automaticTurns: 2 });

    yield* Effect.promise(() => finishTurn(pilotId, "Waiting on you."));
    yield* Effect.promise(async () => handlerOf(pilots.setArchived)(ctx, { threadId: pilotId, archived: true }));
    expect(yield* port.message({ threadId: crewId!, message: "One more thing.", interrupt: false })).toContain("Sent to");
    yield* Effect.promise(() => finishTurn(crewId!, "Done."));
    yield* wakePilot(pilotId);
    expect(messagesOf(pilotId).filter((message) => message.role === "user")).toHaveLength(2);
    expect(thread(pilotId).lastRun).not.toMatchObject({ issue: expect.anything() });
  }));
});
