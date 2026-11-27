import { PLAN_TOOL_NAME } from "@autopr/shared/tool-parts";
import type { ModelMessage, UIMessage, UIMessageChunk } from "ai";
import { Option, Predicate, Schema } from "effect";

export const SUBMIT_PLAN_TOOL_NAME = "submit_plan";

const PlanList = (description: string) => Schema.optional(Schema.Array(Schema.String).annotate({ description }));

export const PlanSubmission = Schema.Struct({
  needed: Schema.Boolean.annotate({
    description: "false when the request needs no code change (a question, explanation, review, or diagnosis) or is a trivially small edit; true otherwise.",
  }),
  goal: Schema.optional(Schema.String.annotate({ description: "One sentence: the outcome the executor must deliver." })),
  assumptions: PlanList("Ambiguities you resolved yourself, each with the choice you made."),
  files: PlanList("Files or areas the executor will read or change."),
  steps: PlanList("Ordered, concrete implementation steps."),
  checks: PlanList("Acceptance checks the executor must verify before finishing: commands to run and behaviour to confirm."),
});

export type PlanSubmission = typeof PlanSubmission.Type;

export const planSubmissionSchema = Schema.toStandardSchemaV1(Schema.toStandardJSONSchemaV1(PlanSubmission));

export interface AgentPlan {
  readonly goal: string;
  readonly assumptions: readonly string[];
  readonly files: readonly string[];
  readonly steps: readonly string[];
  readonly checks: readonly string[];
}

const cleanList = (items: readonly string[] | undefined) =>
  (items ?? []).map((item) => item.trim()).filter((item) => item.length > 0);

export function agentPlanFromSubmission(input: unknown): Option.Option<AgentPlan> {
  return Schema.decodeUnknownOption(PlanSubmission)(input).pipe(Option.flatMap((submission) => {
    const goal = submission.goal?.trim() ?? "";
    const steps = cleanList(submission.steps);
    const checks = cleanList(submission.checks);
    if (!submission.needed || !goal || steps.length === 0 || checks.length === 0) return Option.none();
    return Option.some({
      goal,
      assumptions: cleanList(submission.assumptions),
      files: cleanList(submission.files),
      steps,
      checks,
    });
  }));
}

const section = (title: string, lines: readonly string[]) =>
  lines.length > 0 ? [`**${title}**`, ...lines].join("\n") : undefined;

export function formatAgentPlan(plan: AgentPlan): string {
  return [
    `**Goal:** ${plan.goal}`,
    section("Assumptions", plan.assumptions.map((item) => `- ${item}`)),
    section("Files", plan.files.map((item) => `- ${item}`)),
    section("Steps", plan.steps.map((item, index) => `${index + 1}. ${item}`)),
    section("Acceptance checks", plan.checks.map((item) => `- ${item}`)),
  ].filter(Predicate.isString).join("\n\n");
}

function executorPlanText(content: string) {
  return [
    "<plan source=\"read-only planner\">",
    "I planned this request with a read-only pass. I will now carry out this plan without asking clarifying questions, resolving any remaining ambiguity with the most reasonable choice and stating it in my final reply. Before I finish, I will verify every acceptance check and report each result; if one cannot pass, I will say exactly why.",
    "",
    content,
    "</plan>",
  ].join("\n");
}

export function agentPlanMessage(plan: AgentPlan): ModelMessage {
  return { role: "assistant", content: [{ type: "text", text: executorPlanText(formatAgentPlan(plan)) }] };
}

const planPayload = (plan: AgentPlan) => ({
  input: { goal: plan.goal },
  output: { content: formatAgentPlan(plan), details: { plan } },
});

export function agentPlanPart(plan: AgentPlan, toolCallId: string): UIMessage["parts"][number] {
  return { type: "dynamic-tool", toolName: PLAN_TOOL_NAME, toolCallId, state: "output-available", ...planPayload(plan) };
}

export function agentPlanChunks(plan: AgentPlan, toolCallId: string): UIMessageChunk[] {
  const { input, output } = planPayload(plan);
  return [
    { type: "tool-input-available", toolCallId, toolName: PLAN_TOOL_NAME, input, dynamic: true },
    { type: "tool-output-available", toolCallId, output, dynamic: true },
  ];
}

function planContent(part: UIMessage["parts"][number]) {
  if (part.type !== "dynamic-tool" || part.toolName !== PLAN_TOOL_NAME || part.state !== "output-available") return undefined;
  const output = part.output;
  return Predicate.isObject(output) && Predicate.isString(output.content) ? output.content : undefined;
}

export function replayAgentPlanParts(parts: UIMessage["parts"]): UIMessage["parts"] {
  return parts.flatMap((part): UIMessage["parts"] => {
    if (part.type === "dynamic-tool" && part.toolName === PLAN_TOOL_NAME) {
      const content = planContent(part);
      return content === undefined ? [] : [{ type: "text", text: executorPlanText(content), state: "done" }, { type: "step-start" }];
    }
    return [part];
  });
}
