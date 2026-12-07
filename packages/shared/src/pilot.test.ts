import { describe, expect, it } from "vite-plus/test";

import { digestNeedsYou } from "./pilot";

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
});
