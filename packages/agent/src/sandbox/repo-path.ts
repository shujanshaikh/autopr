import { resolvedSandboxProvider, type SandboxProvider } from "@autopr/config/sandbox-providers";

export type { SandboxProvider } from "@autopr/config/sandbox-providers";

export const SANDBOX_IDLE_MINUTES = 15;

export const DEFAULT_SANDBOX_WORKDIR = "/home";
const DAYTONA_SANDBOX_HOME = "/home/daytona";
export const E2B_SANDBOX_WORKDIR = "/home/autopr";
export const SDK_SANDBOX_WORKDIR = "/workspace";
export const INSTABOX_SANDBOX_WORKDIR = "/data/workspace";
export const BOAT_SANDBOX_WORKDIR = "/home/user";

export function sandboxDefaultWorkDir(provider: SandboxProvider): string {
  if (provider === "daytona") return DEFAULT_SANDBOX_WORKDIR;
  return sandboxUserHome(provider);
}

export function sandboxUserHome(provider: SandboxProvider): string {
  if (provider === "daytona") return DAYTONA_SANDBOX_HOME;
  if (provider === "e2b") return E2B_SANDBOX_WORKDIR;
  if (provider === "boat") return BOAT_SANDBOX_WORKDIR;
  return provider === "instabox" ? INSTABOX_SANDBOX_WORKDIR : SDK_SANDBOX_WORKDIR;
}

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

export function projectRepositoryPath(project: {
  sandboxWorkDir?: string;
  sandboxProvider?: SandboxProvider;
  repoName: string;
}): string {
  const workDir = sandboxDefaultWorkDir(resolvedSandboxProvider(project.sandboxProvider)).replace(/\/+$/, "");
  return project.sandboxWorkDir?.trim() || `${workDir}/${repositoryDirectoryName(project.repoName)}`;
}
