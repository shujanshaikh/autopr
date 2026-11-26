import { createFileRoute } from "@tanstack/react-router";

import { LandingPage } from "#/components/landing/landing-page";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "AutoPR | Your autonomous code companion" },
      {
        name: "description",
        content:
          "AutoPR reviews, refactors, and ships pull requests so your team stays in flow while focused agents handle the busywork.",
      },
    ],
  }),
  component: LandingPage,
});
