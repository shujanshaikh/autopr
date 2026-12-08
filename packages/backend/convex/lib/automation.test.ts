import { describe, expect, it } from "vite-plus/test";

import { nextAutomationRun, parseAutomationSchedule } from "./automation";

const now = Date.parse("2026-12-08T09:01:00Z");
const next = (input: Parameters<typeof parseAutomationSchedule>[0]) => new Date(parseAutomationSchedule(input, now).nextRunAt).toISOString().slice(0, 16);

describe("parseAutomationSchedule", () => {
  it("reads a time, an interval or a cron, in the automation's time zone", () => {
    expect(next({ at: "in 20 minutes" })).toBe("2026-12-08T09:21");
    expect(next({ at: "2026-12-09T09:00", tz: "Europe/Berlin" })).toBe("2026-12-09T08:00");
    expect(next({ at: "2026-12-09T09:00:00+05:30" })).toBe("2026-12-09T03:30");
    expect(next({ every: "5 minutes" })).toBe("2026-12-08T09:06");
    expect(next({ every: "2h" })).toBe("2026-12-08T11:01");
    expect(next({ cron: "0 9 * * 1-5", tz: "Europe/Berlin" })).toBe("2026-12-09T08:00");
  });

  it("refuses what it cannot run", () => {
    for (const [input, message] of [
      [{}, "exactly one"],
      [{ every: "5 minutes", cron: "* * * * *" }, "exactly one"],
      [{ every: "often" }, "not a duration"],
      [{ every: "0 minutes" }, "not a duration"],
      [{ at: "tomorrow" }, "not a time"],
      [{ at: "2026-12-01T09:00" }, "already passed"],
      [{ cron: "*/30 * * * * *" }, "not a cron"],
      [{ cron: "2027-01-01T09:00:00" }, "not a cron"],
      [{ cron: "0 9 31 2 *" }, "never run"],
      [{ cron: "0 9 * * *", tz: "Mars/Base" }, "time zone"],
      [{ every: "2 hours", expires: "in 1 hour" }, "never run"],
    ] as const) {
      expect(() => parseAutomationSchedule(input, now), JSON.stringify(input)).toThrow(message);
    }
  });
});

describe("nextAutomationRun", () => {
  it("keeps an interval's phase, skips missed slots, and stops when it expires", () => {
    const schedule = parseAutomationSchedule({ every: "5 minutes", expires: "in 1 hour" }, now);
    expect(nextAutomationRun(schedule, now + 12 * 60_000)).toBe(now + 15 * 60_000);
    expect(nextAutomationRun(schedule, now + 58 * 60_000)).toBe(now + 60 * 60_000);
    expect(nextAutomationRun(schedule, now + 60 * 60_000)).toBeUndefined();
  });

  it("follows the time zone across a daylight saving change, and runs a set time once", () => {
    const weekdays = { ...parseAutomationSchedule({ cron: "0 9 * * 1-5", tz: "Europe/Berlin" }, now) };
    expect(nextAutomationRun(weekdays, Date.parse("2026-10-23T10:00:00Z"))).toBe(Date.parse("2026-10-26T08:00:00Z"));
    expect(nextAutomationRun(weekdays, Date.parse("2026-10-22T10:00:00Z"))).toBe(Date.parse("2026-10-23T07:00:00Z"));
    const once = parseAutomationSchedule({ at: "in 20 minutes" }, now);
    expect(nextAutomationRun(once, once.nextRunAt)).toBeUndefined();
  });
});
