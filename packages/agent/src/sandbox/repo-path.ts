export const SANDBOX_IDLE_MINUTES = 2;

export const SANDBOX_HOME = "/home/user";

function repositoryDirectoryName(repoName: string): string {
  const cleaned = repoName
    .trim()
    .replace(/\.git$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 120);

  if (!cleaned) {
    throw new Error("Repository name resolved to an empty sandbox directory.");
  }

  return cleaned;
}

export function projectRepositoryPath(project: { sandboxWorkDir?: string; repoName: string }): string {
  return project.sandboxWorkDir?.trim() || `${SANDBOX_HOME}/${repositoryDirectoryName(project.repoName)}`;
}
