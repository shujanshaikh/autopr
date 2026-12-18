export const MARK_OPENED_THROTTLE_MS = 5 * 60_000;

export function projectRecency(project: { lastOpenedAt?: number; updatedAt: number }) {
  return project.lastOpenedAt ?? project.updatedAt;
}

export function mostRecentProject<T extends { lastOpenedAt?: number; updatedAt: number }>(
  projects: readonly T[],
): T | undefined {
  return projects.reduce<T | undefined>(
    (latest, project) =>
      !latest || projectRecency(project) > projectRecency(latest)
        ? project
        : latest,
    undefined,
  );
}

export function shouldSkipMarkOpened(
  project: { projectId: string; lastOpenedAt?: number; updatedAt: number },
  projects: readonly { projectId: string; lastOpenedAt?: number; updatedAt: number }[],
  now: number,
): boolean {
  if (project.lastOpenedAt === undefined || now - project.lastOpenedAt >= MARK_OPENED_THROTTLE_MS) {
    return false;
  }
  const current = project.lastOpenedAt;
  return projects.every(
    (other) => other.projectId === project.projectId || current > projectRecency(other),
  );
}
