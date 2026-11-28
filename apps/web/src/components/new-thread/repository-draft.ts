import type { SandboxProvider } from "@autopr/config/sandbox-providers";
import { createContext, use } from "react";

import type { GithubOAuthRepository } from "#/lib/github-api";

export type RepositoryDraft = {
  repository?: GithubOAuthRepository;
  provider: SandboxProvider;
};

export type RepositoryDraftControls = RepositoryDraft & {
  addRepository: (repository?: GithubOAuthRepository) => void;
  closeDraft: () => void;
  setProvider: (provider: SandboxProvider) => void;
};

export const RepositoryDraftContext = createContext<RepositoryDraftControls>({
  provider: "daytona",
  addRepository: () => undefined,
  closeDraft: () => undefined,
  setProvider: () => undefined,
});

export function useRepositoryDraft() {
  return use(RepositoryDraftContext);
}
