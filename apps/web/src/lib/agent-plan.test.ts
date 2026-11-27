import { convertToModelMessages, type UIMessage } from "ai";
import { Option } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  agentPlanChunks,
  agentPlanFromSubmission,
  agentPlanMessage,
  agentPlanPart,
  formatAgentPlan,
  replayAgentPlanParts,
} from "./agent-plan";
import { sanitizeMessageForModelConversion } from "./chat-messages";

const submission = {
  needed: true,
  goal: " Retry failed fetches ",
  assumptions: ["Three attempts is enough", " "],
  files: ["src/fetch.ts"],
  steps: ["Wrap fetch in a retry loop", "Add a test for a flaky server"],
  checks: ["pnpm test passes"],
};

describe("agentPlanFromSubmission", () => {
  it("keeps a complete plan and trims blank entries", () => {
    expect(agentPlanFromSubmission(submission)).toEqual(Option.some({
      goal: "Retry failed fetches",
      assumptions: ["Three attempts is enough"],
      files: ["src/fetch.ts"],
      steps: ["Wrap fetch in a retry loop", "Add a test for a flaky server"],
      checks: ["pnpm test passes"],
    }));
  });

  it("returns no plan when the planner says none is needed or the plan has nothing to do", () => {
    expect(agentPlanFromSubmission({ needed: false })).toEqual(Option.none());
    expect(agentPlanFromSubmission({ ...submission, steps: [" "] })).toEqual(Option.none());
    expect(agentPlanFromSubmission({ ...submission, checks: [] })).toEqual(Option.none());
    expect(agentPlanFromSubmission({ ...submission, goal: "" })).toEqual(Option.none());
    expect(agentPlanFromSubmission({ goal: "missing needed" })).toEqual(Option.none());
  });
});

describe("plan presentation and replay", () => {
  const plan = Option.getOrThrow(agentPlanFromSubmission(submission));

  it("formats the spec as readable markdown", () => {
    expect(formatAgentPlan(plan)).toBe([
      "**Goal:** Retry failed fetches",
      "**Assumptions**\n- Three attempts is enough",
      "**Files**\n- src/fetch.ts",
      "**Steps**\n1. Wrap fetch in a retry loop\n2. Add a test for a flaky server",
      "**Acceptance checks**\n- pnpm test passes",
    ].join("\n\n"));
  });

  it("streams the same tool part it persists", () => {
    const part = agentPlanPart(plan, "plan-1");
    const [input, output] = agentPlanChunks(plan, "plan-1");
    expect(part).toMatchObject({ type: "dynamic-tool", toolName: "plan", toolCallId: "plan-1", state: "output-available" });
    expect(input).toMatchObject({ type: "tool-input-available", toolCallId: "plan-1", toolName: "plan", dynamic: true });
    expect(input && "input" in input ? input.input : undefined).toEqual("input" in part ? part.input : null);
    expect(output && "output" in output ? output.output : undefined).toEqual("output" in part ? part.output : null);
  });

  it("hands the live plan to the builder as user context so the request never ends on an assistant message", () => {
    expect(agentPlanMessage(plan).role).toBe("user");
  });

  it("replays a persisted plan with the text the executor first saw", async () => {
    const message: UIMessage = {
      id: "assistant-1",
      role: "assistant",
      parts: [agentPlanPart(plan, "plan-1"), { type: "step-start" }, { type: "text", text: "Done.", state: "done" }],
    };
    const replayed = await convertToModelMessages([sanitizeMessageForModelConversion(message)]);
    expect(replayed[0]).toEqual({ role: "assistant", content: agentPlanMessage(plan).content });
    expect(replayed[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "Done." }] });
    expect(JSON.stringify(replayed)).not.toContain("\"plan-1\"");
  });

  it("drops a plan part that never finished", () => {
    expect(replayAgentPlanParts([{ type: "dynamic-tool", toolName: "plan", toolCallId: "p", state: "input-available", input: {} }])).toEqual([]);
  });
});
