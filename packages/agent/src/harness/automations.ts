import { Effect, Result, Schema } from "effect";

import { TrimmedText } from "../internal/schema";
import { agentTool, type AgentTool } from "../tool";
import { READ_ONLY_TOOLS } from "./tools";

export class AutomationError extends Schema.TaggedError<AutomationError>()("AutomationError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const AutomationResult = Schema.Struct({
  state: Schema.optionalKey(Schema.Unknown),
  done: Schema.optionalKey(Schema.Boolean),
  send: Schema.optionalKey(Schema.Struct({ prompt: Schema.String.check(Schema.isPattern(/\S/)) })),
});

export type AutomationResult = typeof AutomationResult.Type;

const decodeResult = Schema.decodeUnknownResult(Schema.NullOr(AutomationResult), { onExcessProperty: "error" });

export function decodeAutomationResult(value: unknown): AutomationResult | undefined {
  const decoded = decodeResult(value);
  return Result.isSuccess(decoded) ? decoded.success ?? {} : undefined;
}

const CreateInput = Schema.Struct({
  name: TrimmedText(1, 60, "A short label shown in lists."),
  code: TrimmedText(1, 20_000, "The JavaScript to run on each trigger."),
  at: Schema.optional(Schema.String.annotate({
    description: 'Run once at this time: "in 20 minutes", a wall-clock time in tz such as "2026-10-27T09:00", or an instant with an offset.',
  })),
  every: Schema.optional(Schema.String.annotate({ description: 'Run at this interval, such as "5 minutes", "2 hours" or "1 day".' })),
  cron: Schema.optional(Schema.String.annotate({ description: 'Run on this five-field cron expression in tz, such as "0 9 * * 1-5".' })),
  tz: Schema.optional(Schema.String.annotate({ description: "IANA time zone, such as Europe/Berlin. Default UTC." })),
  expires: Schema.optional(Schema.String.annotate({ description: 'When it stops for good, written like at, such as "in 8 hours".' })),
});

const IdInput = Schema.Struct({ id: TrimmedText(1, 100, "The automation's ID from automation_list.") });

export type AutomationCreateInput = typeof CreateInput.Type;
export type AutomationIdInput = typeof IdInput.Type;

export interface AutomationPort {
  readonly create: (input: AutomationCreateInput) => Effect.Effect<string, AutomationError>;
  readonly list: () => Effect.Effect<string, AutomationError>;
  readonly pause: (input: AutomationIdInput) => Effect.Effect<string, AutomationError>;
  readonly resume: (input: AutomationIdInput) => Effect.Effect<string, AutomationError>;
  readonly remove: (input: AutomationIdInput) => Effect.Effect<string, AutomationError>;
}

const CREATE_DESCRIPTION = `Create an automation: JavaScript that Autopr runs once at a time, at an interval or on a cron, without calling a model, so a run that finds nothing costs no tokens. Use it when the user asks you to schedule, remind, repeat, watch or check back on something, instead of waiting or polling. Give exactly one of at, every or cron.

The code runs like code in execute, with the tools ${READ_ONLY_TOOLS.join(", ")} and github. It also has state (null on the first run), now (epoch milliseconds) and runs (how many runs came before). Return nothing to stay quiet, or { state?, done?, send? }:
- send: { prompt } sends that prompt to this thread and starts a turn, or waits until the thread is free. Say what happened and what to do, with the relevant logs.
- state is kept for the next run. Record what was already sent so it is not sent again.
- done: true ends the automation.

Prefer tools.github for checks: every machine tool wakes this thread's VM, which costs money, so use those only every hour or less often. Try the code with execute first. Example, every "5 minutes":
const { check_runs } = await tools.github({ path: "/commits/main/check-runs" });
const failed = check_runs.filter((run) => run.conclusion === "failure");
if (failed.length === 0 || state === failed[0].head_sha) return;
const logs = await tools.github({ path: "/actions/jobs/" + failed[0].id + "/logs" });
return { state: failed[0].head_sha, send: { prompt: "CI failed on main: " + failed.map((run) => run.name).join(", ") + ". Find the cause and fix it.\\n\\n" + logs.slice(-4000) } };`;

export function automationTools(port: AutomationPort): AgentTool[] {
  return [
    agentTool("automation_create", CREATE_DESCRIPTION, CreateInput, port.create),
    agentTool("automation_list", "List this project's automations with their triggers, code, status and latest run.", Schema.Struct({}), port.list),
    agentTool("automation_pause", "Pause an automation. It keeps its settings and does not run until resumed.", IdInput, port.pause),
    agentTool("automation_resume", "Resume a paused automation. One whose time passed while it was paused runs once.", IdInput, port.resume),
    agentTool("automation_delete", "Delete an automation for good. To change one, delete it and create it again.", IdInput, port.remove),
  ];
}
