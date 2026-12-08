import { ConvexError, type Infer, v } from "convex/values";
import { Cron } from "croner";

export const MAX_AUTOMATIONS_PER_THREAD = 10;
export const MAX_AUTOMATION_PROMPTS_PER_DAY = 24;
export const MAX_AUTOMATION_FAILURES = 5;
export const AUTOMATION_CLAIM_LIMIT = 50;
export const KEPT_AUTOMATION_RUNS = 10;
export const MAX_AUTOMATION_NAME_LENGTH = 60;
export const MAX_AUTOMATION_CODE_LENGTH = 20_000;
export const MAX_AUTOMATION_STATE_LENGTH = 16_000;
export const AUTOMATION_PROMPT_RETRY_MS = 60_000;
export const AUTOMATION_EXPIRY_GRACE_MS = 2 * 60_000;
export const AUTOMATION_UNFINISHED_RETRY_MS = 60 * 60_000;
export const AUTOMATION_PROMPT_WINDOW_MS = 24 * 60 * 60_000;

const MAX_RUN_TEXT = 2_000;

export const automationTriggerValidator = v.union(
  v.object({ type: v.literal("at"), at: v.number() }),
  v.object({ type: v.literal("every"), everyMs: v.number() }),
  v.object({ type: v.literal("cron"), cron: v.string() }),
);

export type AutomationTrigger = Infer<typeof automationTriggerValidator>;

export const automationStatusValidator = v.union(v.literal("active"), v.literal("paused"), v.literal("done"));

export const automationRunValidator = v.object({
  startedAt: v.number(),
  outcome: v.union(v.literal("quiet"), v.literal("prompted"), v.literal("failed")),
  detail: v.optional(v.string()),
  log: v.optional(v.string()),
});

export type AutomationRun = Infer<typeof automationRunValidator>;

export interface AutomationSchedule {
  trigger: AutomationTrigger;
  timezone: string;
  createdAt: number;
  expiresAt?: number;
}

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
const DURATION = /^(\d+)\s*(m|min|mins|minute|minutes|h|hour|hours|d|day|days|w|week|weeks)$/i;
const WALL_CLOCK = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

const invalid = (message: string) => new ConvexError({ code: "INVALID_AUTOMATION", message });

function duration(input: string) {
  const match = DURATION.exec(input.trim());
  const millis = Number(match?.[1]) * (UNITS[match?.[2]?.[0]?.toLowerCase() ?? ""] ?? 0);
  if (!(millis > 0)) throw invalid(`"${input}" is not a duration. Write one such as "5 minutes", "2 hours" or "1 day".`);
  return millis;
}

function parseTime(input: string, timezone: string, now: number) {
  const text = input.trim();
  const relative = /^in\s+(.+)$/i.exec(text);
  const time = relative
    ? now + duration(relative[1]!)
    : INSTANT.test(text)
      ? Date.parse(text)
      : WALL_CLOCK.test(text)
        ? new Cron(text.length === 16 ? `${text}:00` : text, { timezone, paused: true }).nextRun(new Date(now))?.getTime()
        : Number.NaN;
  if (time === undefined || time <= now) throw invalid(`"${input}" has already passed.`);
  if (Number.isNaN(time)) throw invalid(`"${input}" is not a time. Write one such as "in 20 minutes" or "2026-10-27T09:00".`);
  return time;
}

function cronSchedule(cron: string, timezone: string) {
  if (cron.trim().split(/\s+/).length !== 5) throw new Error("A cron expression has five fields.");
  return new Cron(cron, { timezone, paused: true, mode: "5-part" });
}

export function nextAutomationRun({ trigger, timezone, createdAt, expiresAt }: AutomationSchedule, after: number) {
  const next = trigger.type === "at"
    ? trigger.at > after ? trigger.at : undefined
    : trigger.type === "every"
      ? createdAt + (Math.floor(Math.max(0, after - createdAt) / trigger.everyMs) + 1) * trigger.everyMs
      : cronSchedule(trigger.cron, timezone).nextRun(new Date(after))?.getTime();
  return next !== undefined && (expiresAt === undefined || next <= expiresAt) ? next : undefined;
}

export function parseAutomationSchedule(
  input: { at?: string; every?: string; cron?: string; tz?: string; expires?: string },
  now: number,
): AutomationSchedule & { nextRunAt: number } {
  const timezone = input.tz?.trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw invalid(`"${timezone}" is not an IANA time zone.`);
  }
  const { at, every, cron } = input;
  if ([at, every, cron].filter((value) => value !== undefined).length !== 1) throw invalid("Give exactly one of at, every or cron.");
  const trigger: AutomationTrigger = at !== undefined
    ? { type: "at", at: parseTime(at, timezone, now) }
    : every !== undefined
      ? { type: "every", everyMs: duration(every) }
      : { type: "cron", cron: cron!.trim() };
  const schedule = {
    trigger,
    timezone,
    createdAt: now,
    ...(input.expires === undefined ? {} : { expiresAt: parseTime(input.expires, timezone, now) }),
  };
  let nextRunAt: number | undefined;
  try {
    nextRunAt = nextAutomationRun(schedule, now);
  } catch {
    throw invalid(`"${cron}" is not a cron expression. Use five fields, such as "0 9 * * 1-5".`);
  }
  if (nextRunAt === undefined) throw invalid("This automation would never run.");
  return { ...schedule, nextRunAt };
}

export function boundedAutomationRun(run: AutomationRun): AutomationRun {
  return {
    ...run,
    ...(run.detail ? { detail: run.detail.slice(0, MAX_RUN_TEXT) } : {}),
    ...(run.log ? { log: run.log.slice(-MAX_RUN_TEXT) } : {}),
  };
}
