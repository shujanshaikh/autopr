import { api } from "@autopr/backend/convex/_generated/api";
import { useQuery } from "convex/react";

import { savedProjects, useLiveOrSaved } from "#/lib/saved-data";
import { useSignedIn } from "#/lib/signed-in";

export function useProjects() {
  const isAuthenticated = useSignedIn();
  const live = useQuery(api.projects.list, isAuthenticated ? {} : "skip");
  return { live: live !== undefined, projects: useLiveOrSaved("projects", live, savedProjects) };
}
