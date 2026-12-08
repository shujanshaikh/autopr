import { describe, expect, it } from "vite-plus/test";

import { describeAutomationTrigger } from "./automation";

describe("describeAutomationTrigger", () => {
  it("reads common triggers aloud and shows other cron expressions as written", () => {
    const every = (everyMs: number) => describeAutomationTrigger({ type: "every", everyMs }, "UTC");
    expect([every(300_000), every(3_600_000), every(5_400_000), every(172_800_000)]).toEqual(["Every 5 minutes", "Every hour", "Every 90 minutes", "Every 2 days"]);
    const cron = (text: string, timezone = "UTC") => describeAutomationTrigger({ type: "cron", cron: text }, timezone);
    expect(cron("5 9 * * *", "America/New_York")).toBe("Daily at 09:05 New York");
    expect(cron("0 9 * * 1-5")).toBe("Weekdays at 09:00 UTC");
    expect(cron("*/10 * * * *")).toBe("*/10 * * * * UTC");
    expect(describeAutomationTrigger({ type: "at", at: Date.UTC(2026, 9, 27, 8) }, "Europe/Berlin")).toBe("Once at 27 Oct 2026, 09:00 Europe/Berlin");
  });
});
