import { describe, expect, it } from "vite-plus/test";

import { pilotMessageMetadata, pilotMessageOf, digestNeedsYou, isPilotFace } from "./pilot";

describe("pilot digest", () => {
  const digest = [
    "# Mobile digest",
    "",
    "## Needs you",
    "- Approve merging **#12** (login redirect)",
    "* Pick an auth provider: Clerk or WorkOS",
    "1. Add `STRIPE_KEY` to the project environment",
    "- [ ] Review the migration plan",
    "",
    "Some prose that is not an item.",
    "",
    "## What's new",
    "- #11 merged",
    "",
    "## In progress",
    "- Push notifications",
  ].join("\n");

  it("reads the items under Needs you and stops at the next section", () => {
    expect(digestNeedsYou(digest)).toEqual([
      "Approve merging **#12** (login redirect)",
      "Pick an auth provider: Clerk or WorkOS",
      "Add `STRIPE_KEY` to the project environment",
      "Review the migration plan",
    ]);
  });

  it("keeps only the first five items", () => {
    const many = ["## Needs you", ...Array.from({ length: 8 }, (_, index) => `- item ${index + 1}`)].join("\n");
    expect(digestNeedsYou(many)).toEqual(["item 1", "item 2", "item 3", "item 4", "item 5"]);
  });

  it("is empty when nothing needs the user or the section is missing", () => {
    expect(digestNeedsYou("## Needs you\n- None\n\n## What's new\n- #11 merged")).toEqual([]);
    expect(digestNeedsYou("## What's new\n- #11 merged")).toEqual([]);
    expect(digestNeedsYou("")).toEqual([]);
  });
});

describe("pilot messages", () => {
  it("round-trips the message kind and rejects other metadata", () => {
    expect(pilotMessageOf(pilotMessageMetadata("from_pilot", "Mobile"))).toEqual({ kind: "from_pilot", name: "Mobile", reports: [] });
    const reports = [{ threadId: "t-1", title: "Fix login", status: "idle", pullRequest: { number: 12, url: "https://github.com/acme/app/pull/12" } }];
    expect(pilotMessageOf(pilotMessageMetadata("crew_report", "Mobile", reports))).toEqual({ kind: "crew_report", name: "Mobile", reports });
    expect(pilotMessageOf({ pilot: { kind: "crew_report", reports: [{ threadId: 4 }, "x"] } })?.reports).toEqual([]);
    expect(pilotMessageOf({ pilot: { kind: "other" } })).toBeUndefined();
    expect(pilotMessageOf({ autopilot: { kind: "ci" } })).toBeUndefined();
    expect(pilotMessageOf(null)).toBeUndefined();
  });

  it("accepts only known faces", () => {
    expect(isPilotFace("compass")).toBe(true);
    expect(isPilotFace("skull")).toBe(false);
  });
});
