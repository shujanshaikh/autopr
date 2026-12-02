import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { CREW_TOOL_NAMES } from "@autopr/shared/agent-contract";
import { CrewError, crewMcpTools, type CrewPort } from "./crew";

function port(overrides: Partial<CrewPort> = {}): CrewPort {
  const unused = () => Effect.fail(new CrewError({ message: "unused" }));
  return { list: unused, start: unused, message: unused, read: unused, add: unused, release: unused, openPullRequest: unused, ...overrides };
}

const call = (tools: ReturnType<typeof crewMcpTools>, name: string, input: unknown) =>
  tools.find((tool) => tool.name === name)!.call(input);

describe("crew tools", () => {
  it.effect("exposes every crew tool and hands each call to the Pilot's port", () => Effect.gen(function* () {
    const started: unknown[] = [];
    const tools = crewMcpTools(port({
      start: (input) => Effect.sync(() => {
        started.push(input);
        return "Started crew thread t-2.";
      }),
    }));
    expect(tools.map((tool) => tool.name).sort()).toEqual([...CREW_TOOL_NAMES].sort());

    expect(yield* call(tools, "crew_start", { title: "  Fix login ", prompt: "Fix the login redirect." })).toBe("Started crew thread t-2.");
    expect(started).toEqual([{ title: "Fix login", prompt: "Fix the login redirect." }]);
  }));

  it.effect("shows the Pilot why a crew action failed", () => Effect.gen(function* () {
    const tools = crewMcpTools(port({
      message: () => Effect.fail(new CrewError({ message: '"Fix login" is still working. Wait for its crew report.' })),
    }));
    const failure = yield* Effect.flip(call(tools, "crew_message", { threadId: "t-2", message: "Add a test." }));
    expect(failure).toMatchObject({ message: expect.stringContaining("still working") });
  }));
});
