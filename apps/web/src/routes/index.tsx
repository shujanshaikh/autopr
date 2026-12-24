import { createFileRoute } from "@tanstack/react-router";

import { LandingPage } from "#/components/landing/landing-page";
import displayFont from "#/fonts/funnel/funnel-display-latin.woff2?url";
import textFont from "#/fonts/funnel/funnel-sans-latin.woff2?url";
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
    links: [
      ...[displayFont, textFont].map((href) => ({
        rel: "preload",
        as: "font",
        type: "font/woff2",
        href,
        crossOrigin: "anonymous" as const,
      })),
      { rel: "stylesheet", href: landingCss },
    ],
  }),
  component: LandingPage,
});
