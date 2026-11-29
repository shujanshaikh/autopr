import { createContext, use } from "react";

import type { GithubOAuthRepository } from "#/lib/github-api";

export type RepositoryDraft = {
  repository?: GithubOAuthRepository;
};

export type RepositoryDraftControls = RepositoryDraft & {
  addRepository: (repository?: GithubOAuthRepository) => void;
  closeDraft: () => void;
};

export const RepositoryDraftContext = createContext<RepositoryDraftControls>({
  addRepository: () => undefined,
  closeDraft: () => undefined,
});

export function useRepositoryDraft() {
  return use(RepositoryDraftContext);
}
