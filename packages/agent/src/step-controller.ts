import type {
  ModelMessage,
  PrepareStepFunction,
  StepResult,
  ToolSet,
} from "ai";

const REPEATED_FAILURE_LIMIT = 3;
const REPEATED_RESULT_LIMIT = 5;

interface AgentToolLoopDetection {
  kind: "repeated_failure" | "repeated_result";
  toolNames: string[];
  repetitions: number;
}

/**
 * Runs `prepareStep`, then disables tools for one step once the agent repeats
 * the same failing call, or gets the same result, too many times in a row.
 */
export function createAgentStepController(prepareStep: PrepareStepFunction<ToolSet>): PrepareStepFunction<ToolSet> {
  let intervened = false;

  return async (input) => {
    const prepared = await prepareStep(input);
    if (intervened) return prepared;

    const detection = detectRepeatedToolLoop(input.steps);
    if (!detection) return prepared;

    intervened = true;
    // AI SDK 7 carries a messages override into later steps, so rebuild this
    // step's history instead of extending an earlier override.
    const messages = prepared?.messages ?? [...input.initialMessages, ...input.responseMessages];

    return {
      ...prepared,
      messages: [...messages, toolLoopNotice(detection)],
      toolChoice: "none",
      activeTools: [],
    };
  };
}

export function detectRepeatedToolLoop(steps: Array<StepResult<ToolSet>>): AgentToolLoopDetection | undefined {
  const observations = steps.flatMap((step) => {
    if (step.toolCalls.length === 0) return [];
    return [{
      calls: stableStringify(step.toolCalls.map((call) => ({
        toolName: call.toolName,
        input: call.input,
      }))),
      // Tool-call ids are unique per step, so compare only the semantic result.
      results: stableStringify(step.content.map((part) => {
        if (part.type === "tool-result") {
          return { type: part.type, toolName: part.toolName, output: comparableOutput(part.toolName, part.output) };
        }
        if (part.type === "tool-error") {
          return { type: part.type, toolName: part.toolName, error: part.error };
        }
        return undefined;
      }).filter((result) => result !== undefined)),
      failed: step.content.some((part) => part.type === "tool-error")
        || step.toolResults.some((result) => isFailedToolOutput(result.output)),
      toolNames: [...new Set(step.toolCalls.map((call) => call.toolName))],
    }];
  });
  const latest = observations.at(-1);
  if (!latest) return undefined;

  const failedTail = observations.slice(-REPEATED_FAILURE_LIMIT);
  if (
    failedTail.length === REPEATED_FAILURE_LIMIT
    && failedTail.every((observation) => observation.failed && observation.calls === latest.calls)
  ) {
    return {
      kind: "repeated_failure",
      toolNames: latest.toolNames,
      repetitions: REPEATED_FAILURE_LIMIT,
    };
  }

  const unchangedTail = observations.slice(-REPEATED_RESULT_LIMIT);
  if (
    unchangedTail.length === REPEATED_RESULT_LIMIT
    && unchangedTail.every((observation) =>
      observation.calls === latest.calls && observation.results === latest.results)
  ) {
    return {
      kind: "repeated_result",
      toolNames: latest.toolNames,
      repetitions: REPEATED_RESULT_LIMIT,
    };
  }

  return undefined;
}

// Sandbox SDK metadata that names a one-off output replay: after `output:` for a
// truncated run, and after the sha line for a long read_file page.
const RUN_REPLAY = /^((?:OK|FAILED)[^\n]*\noutput:\nname=)run_[0-9a-f]{32}( cursor=0 use=process_logs\n)/;
const READ_REPLAY = /^(OK[^\n]*\noutput:\nsha=[0-9a-f]+ lines=\d+ nextOffset=\S+\nname=)read_[0-9a-f]{32}( cursor=0 use=process_logs\n)/;

/**
 * Sandbox SDK results start with "OK|FAILED <detail> <seconds>s", and a long
 * result names a one-off output replay. Drop both before comparing two results.
 */
function comparableOutput(toolName: string, output: unknown): unknown {
  if (!isRecord(output) || typeof output.text !== "string") return output;
  let text = output.text.replace(/^((?:OK|FAILED)\b[^\n]*?) \d+(?:\.\d+)?s\b/, "$1");
  // A run only names a replay when its output was cut.
  if (toolName === "run" && text.includes(" bytes cut, use process_logs]")) text = text.replace(RUN_REPLAY, "$1replay$2");
  if (toolName === "read_file") text = text.replace(READ_REPLAY, "$1replay$2");
  return { ...output, text };
}

function isFailedToolOutput(output: unknown): boolean {
  if (!isRecord(output)) return false;
  if (typeof output.text === "string" && output.text.startsWith("FAILED")) return true;
  if (typeof output.error === "string" && output.error.trim()) return true;

  const details = isRecord(output.details) ? output.details : output;
  return typeof details.error === "string" && details.error.trim().length > 0
    || details.timedOut === true
    || typeof details.exitCode === "number" && details.exitCode !== 0;
}

function stableStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(normalizeJson(value, seen)) ?? "undefined";
}

function normalizeJson(value: unknown, seen: WeakSet<object>): unknown {
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (Array.isArray(value)) return value.map((item) => normalizeJson(item, seen));
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, normalizeJson(item, seen)]),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolLoopNotice(detection: AgentToolLoopDetection): ModelMessage {
  const behavior = detection.kind === "repeated_failure"
    ? "failed"
    : "returned the same result";
  return {
    role: "user",
    content:
      `<harness_notice type="repeated_tool_loop">The same ${detection.toolNames.join(", ")} tool call ` +
      `${behavior} ${detection.repetitions} times without progress. Tool use is disabled for this step. ` +
      "Give the user a concise status, the evidence-backed blocker, and the smallest useful next action. " +
      "Do not claim the task succeeded.</harness_notice>",
  };
}
