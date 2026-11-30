import { describe, expect, it } from "@effect/vitest";
import type { ToolExecutionOptions } from "ai";
import { Effect } from "effect";

import { CREW_TOOL_NAMES } from "@autopr/shared/agent-contract";
import { CrewError, makeCrewTools, type CrewPort } from "./crew";

const executionOptions: ToolExecutionOptions<Record<string, never>> = { toolCallId: "crew-1", messages: [], context: {} };

function port(overrides: Partial<CrewPort> = {}): CrewPort {
  const unused = () => Effect.fail(new CrewError({ message: "unused" }));
  return { list: unused, start: unused, message: unused, read: unused, add: unused, release: unused, openPullRequest: unused, ...overrides };
}

const execute = (tools: Effect.Success<ReturnType<typeof makeCrewTools>>, name: string, input: unknown) =>
  Effect.tryPromise({
    try: () => Promise.resolve(tools[name]!.execute!(input, executionOptions) as PromiseLike<{ content: string }>),
    catch: (error) => error instanceof Error ? error.message : String(error),
  });

describe("crew tools", () => {
  it.effect("exposes every crew tool and hands each call to the Pilot's port", () => Effect.gen(function* () {
    const started: unknown[] = [];
    const tools = yield* makeCrewTools(port({
      start: (input) => Effect.sync(() => {
        started.push(input);
        return "Started crew thread t-2.";
      }),
    }));
    expect(Object.keys(tools).sort()).toEqual([...CREW_TOOL_NAMES].sort());

    const result = yield* execute(tools, "crew_start", { title: "Fix login", prompt: "Fix the login redirect." });
    expect(result.content).toBe("Started crew thread t-2.");
    expect(started).toEqual([{ title: "Fix login", prompt: "Fix the login redirect." }]);
  }));

  it.effect("shows the Pilot why a crew action failed", () => Effect.gen(function* () {
    const tools = yield* makeCrewTools(port({
      message: () => Effect.fail(new CrewError({ message: '"Fix login" is still working. Wait for its crew report.' })),
    }));
    const failure = yield* Effect.flip(execute(tools, "crew_message", { threadId: "t-2", message: "Add a test." }));
    expect(failure).toContain("still working");
  }));
});
