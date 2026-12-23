import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { Effect } from "effect";

import { ConvexServer } from "#/lib/convex-server";
import { effectiveGitConventions } from "@autopr/runner/git-conventions";

export const userGitConventions = ConvexServer.use((convex) => convex.query(api.userSettings.get, {})).pipe(
  Effect.map(effectiveGitConventions),
);
