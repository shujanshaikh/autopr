import { createFileRoute } from "@tanstack/react-router";

import { LandingPage } from "#/components/landing/landing-page";
import landingCss from "#/landing.css?url";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Autopr | Close the laptop. The work keeps going." },
      {
        name: "description",
        content:
          "Autopr is a coding agent that runs on its own cloud computer. Describe a change, go outside, and come back to a pull request.",
      },
    ],
    links: [{ rel: "stylesheet", href: landingCss }],
  }),
  component: LandingPage,
});
