import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({
  convex: undefined as unknown,
  startTurn: undefined as unknown,
  stopTurn: undefined as unknown,
  readDiff: undefined as unknown,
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
  stopThreadTurn: (...args: unknown[]) => (fakes.stopTurn as (...args: unknown[]) => unknown)(...args),
  readThreadDiff: (...args: unknown[]) => (fakes.readDiff as (...args: unknown[]) => unknown)(...args),
  shipThreadPullRequest: vi.fn(),
}));
const retries = vi.hoisted(() => [] as unknown[]);
vi.mock("#/lib/pilot-trigger", () => ({ triggerPilotWake: async (wake: unknown) => void retries.push(wake) }));

import { describe, expect, it } from "@effect/vitest";

import { getFunctionName, type FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Effect } from "effect";
import { beforeEach } from "vite-plus/test";

import { ApiError } from "./api-route-server";
import { makeCrewPort, runPilotWake } from "./pilot-server";
import { ConvexCallError } from "./convex-server";

type Call = { name: string; args: Record<string, unknown> };
type Turn = { params: { projectId: string; threadId: string }; message: { parts: Array<{ text: string }>; metadata: unknown } };

const summary = (threadId: string, title: string, status = "idle") =>
  ({ threadId, title, status, updatedAt: 1, branch: `autopr/${threadId}`, pullRequest: undefined });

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
    events.push(`turn ${params.threadId}`);
    turns.push({ params, message: input.message });
    return { runId: "run-1", assistantMessageId: "assistant-1" };
  });
  return { calls, turns, names: () => calls.map((entry) => entry.name) };
}

const runWake = (retry?: number) =>
  runPilotWake({ pilotThreadId: "pilot-1", authorId: "owner", ...(retry ? { retry } : {}) }) as Effect.Effect<void, unknown>;
const pilot = { projectId: "project-1", threadId: "pilot-1", name: "Mobile" };
const events: string[] = [];
const port = (driveSaved = true) => makeCrewPort({ authorId: "owner" }, pilot, Effect.sync(() => {
  events.push("drive saved");
  return driveSaved;
}));

beforeEach(() => {
  fakes.convex = undefined;
  fakes.startTurn = undefined;
  events.length = 0;
  retries.length = 0;
});

describe("runPilotWake", () => {
  const ready = () => ({
    status: "ready",
    pilot: { projectId: "project-1", name: "Mobile" },
    reports: [{ ...summary("crew-1", "Fix login"), reportedAt: 10 }, { ...summary("crew-2", "Add push"), reportedAt: 20 }],
  });

  it.effect("sends the Pilot one message for all waiting reports, then marks them delivered", () => Effect.gen(function* () {
    const { turns, calls } = harness({
      "pilots:pendingReports": ready,
      "messages:listRecent": ({ threadId }) => threadId === "crew-1"
        ? [
          { role: "assistant", createdAt: 5, parts: [{ type: "text", text: "Redirect fixed." }] },
          { role: "user", createdAt: 15, parts: [{ type: "text", text: "One more thing" }] },
          { role: "assistant", createdAt: 15, parts: [{ type: "text", text: "Half an answer to the next turn" }] },
        ]
        : [],
    });
    yield* runWake();

    expect(turns).toHaveLength(1);
    expect(turns[0]!.params).toEqual({ projectId: "project-1", threadId: "pilot-1" });
    expect(turns[0]!.message.metadata).toEqual({
      pilot: {
        kind: "crew_report",
        name: "Mobile",
        reports: [
          { threadId: "crew-1", title: "Fix login", status: "idle", reportedAt: 10 },
          { threadId: "crew-2", title: "Add push", status: "idle", reportedAt: 20 },
        ],
      },
    });
    expect(turns[0]!.message.parts[0]!.text).toContain("Crew report: 2 crew threads finished a turn.");
    expect(turns[0]!.message.parts[0]!.text).toContain("Redirect fixed.");
    expect(turns[0]!.message.parts[0]!.text).toContain("already started another turn");
    expect(turns[0]!.message.parts[0]!.text).not.toContain("Half an answer");
    expect(calls.map((call) => call.name)).toEqual([
      "pilots:pendingReports",
      "messages:listRecent",
      "messages:listRecent",
    ]);
  }));

  it.effect("puts the reports back and tries again when the Pilot's turn fails to launch, then shows the failure", () => Effect.gen(function* () {
    const answers = {
      "pilots:pendingReports": ready,
      "messages:listRecent": () => [],
      "pilots:restoreReports": () => null,
      "threads:recordAgentRunIssue": () => null,
    };
    const failed = () => Effect.fail(new ApiError({ status: 502, code: "TRIGGER_FAILED", message: "Trigger.dev is unavailable." }));
    const restored = {
      pilotThreadId: "pilot-1",
      messageId: expect.any(String),
      reports: [{ threadId: "crew-1", reportedAt: 10 }, { threadId: "crew-2", reportedAt: 20 }],
    };

    const first = harness(answers);
    fakes.startTurn = failed;
    yield* runWake();
    expect(first.calls.at(-1)).toEqual({ name: "pilots:restoreReports", args: restored });
    expect([...retries]).toEqual([{ pilotThreadId: "pilot-1", authorId: "owner", retry: 1 }]);

    const last = harness(answers);
    fakes.startTurn = failed;
    yield* runWake(2);
    expect(retries).toHaveLength(1);
    expect(last.calls.map((call) => call.name).slice(-2)).toEqual(["pilots:restoreReports", "threads:recordAgentRunIssue"]);
    expect(last.calls.at(-1)).toMatchObject({
      args: { threadId: "pilot-1", issue: { message: expect.stringContaining("Trigger.dev is unavailable.") } },
    });
  }));
});

describe("crew port", () => {
  it.effect("refuses to message a working thread or a thread outside the crew", () => Effect.gen(function* () {
    harness({ "pilots:crewMember": () => ({ projectId: "project-1", ...summary("crew-1", "Fix login", "working") }) });
    fakes.startTurn = () => Effect.fail(new ApiError({ status: 409, code: "AGENT_RUN_ACTIVE", message: "busy" }));
    const busy = yield* Effect.flip(port().message({ threadId: "crew-1", message: "Add a test.", interrupt: false }));
    expect(busy.message).toBe('"Fix login" is still working. Wait for its crew report, or set interrupt to stop it and send this now.');

    const { turns } = harness({
      "pilots:crewMember": () => {
        throw new ConvexError({ code: "NOT_IN_CREW", message: "That thread is not in this Pilot's crew." });
      },
    });
    const outsider = yield* Effect.flip(port().message({ threadId: "other", message: "Hello", interrupt: false }));
    expect(outsider.message).toBe("That thread is not in this Pilot's crew.");
    expect(turns).toEqual([]);
  }));

  it.effect("stops a working thread and sends the correction once the thread is free", () => Effect.gen(function* () {
    const { turns } = harness({ "pilots:crewMember": () => ({ projectId: "project-1", ...summary("crew-1", "Fix login", "working") }) });
    const start = fakes.startTurn as (...args: unknown[]) => Effect.Effect<unknown>;
    const running = [true, true, false];
    fakes.stopTurn = (params: { threadId: string }) => Effect.sync(() => {
      events.push(`stop ${params.threadId}`);
      return running.shift() ?? false;
    });
    let refusals = 1;
    fakes.startTurn = (...args: unknown[]) => Effect.suspend(() => refusals-- > 0
      ? Effect.fail(new ApiError({ status: 409, code: "AGENT_RUN_ACTIVE", message: "busy" }))
      : start(...args));
    const sent = yield* port().message({ threadId: "crew-1", message: "Use the other API.", interrupt: true });
    expect(sent).toContain('Stopped its turn and sent to "Fix login"');
    expect(events).toEqual(["drive saved", "stop crew-1", "stop crew-1", "turn crew-1"]);
    expect(turns).toHaveLength(1);
  }));

  it.effect("stops and shows the changes only of threads in the crew", () => Effect.gen(function* () {
    const asked: unknown[] = [];
    fakes.stopTurn = () => Effect.succeed(true);
    fakes.readDiff = (...args: unknown[]) => Effect.sync(() => {
      asked.push(args);
      return "diff --git a/src/login.ts b/src/login.ts";
    });
    harness({ "pilots:crewMember": () => ({ projectId: "project-1", ...summary("crew-1", "Fix login", "working") }) });
    expect(yield* port().stop({ threadId: "crew-1" })).toContain('Stopped "Fix login"');
    expect(yield* port().diff({ threadId: "crew-1", path: "src" })).toContain("diff --git a/src/login.ts");
    expect(asked).toEqual([[{ projectId: "project-1", threadId: "crew-1" }, "src"]]);

    harness({
      "pilots:crewMember": () => {
        throw new ConvexError({ code: "NOT_IN_CREW", message: "That thread is not in this Pilot's crew." });
      },
    });
    fakes.stopTurn = () => Effect.die(new Error("stopped a stranger"));
    fakes.readDiff = () => Effect.die(new Error("read a stranger"));
    expect((yield* Effect.flip(port().stop({ threadId: "other" }))).message).toBe("That thread is not in this Pilot's crew.");
    expect((yield* Effect.flip(port().diff({ threadId: "other" }))).message).toBe("That thread is not in this Pilot's crew.");
  }));

  it.effect("loads only the messages it was asked to read", () => Effect.gen(function* () {
    const { calls } = harness({
      "pilots:crewMember": () => ({ projectId: "project-1", ...summary("crew-1", "Fix login") }),
      "messages:listRecent": () => [{ role: "assistant", parts: [{ type: "text", text: "Done." }] }],
    });
    expect(yield* port().read({ threadId: "crew-1", messages: 1 })).toContain("Done.");
    expect(calls).toContainEqual({ name: "messages:listRecent", args: { threadId: "crew-1", limit: 1 } });
  }));
});
