import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { Effect } from "effect";

import { ConvexServer } from "#/lib/convex-server";
import { DEFAULT_GIT_CONVENTIONS, effectiveGitConventions } from "#/lib/git-conventions";

export const userGitConventions = ConvexServer.use((convex) => convex.query(api.userSettings.get, {})).pipe(
  Effect.map(({ commitStyle, commitInstructions, branchNaming, branchInstructions }) =>
    effectiveGitConventions({ commitStyle, commitInstructions, branchNaming, branchInstructions })),
  Effect.catch((error) => Effect.as(Effect.logWarning("Could not read the user's Git settings; using defaults", error), DEFAULT_GIT_CONVENTIONS)),
);
