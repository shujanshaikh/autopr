/** The project the user touched last (opened, else updated); the first one wins a tie. */
export function mostRecentProject<T extends { lastOpenedAt?: number; updatedAt: number }>(
  projects: readonly T[],
): T | undefined {
  return projects.reduce<T | undefined>(
    (latest, project) =>
      !latest || (project.lastOpenedAt ?? project.updatedAt) > (latest.lastOpenedAt ?? latest.updatedAt)
        ? project
        : latest,
    undefined,
  );
}
