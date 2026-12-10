import { createContext, use } from "react";

import type { GithubRepositoryChoice } from "#/lib/github-api";

export type RepositoryDraft = {
  repository?: GithubRepositoryChoice;
};

export type RepositoryDraftControls = RepositoryDraft & {
  addRepository: (repository?: GithubRepositoryChoice) => void;
  closeDraft: () => void;
};

export const RepositoryDraftContext = createContext<RepositoryDraftControls>({
  addRepository: () => undefined,
  closeDraft: () => undefined,
});

export function useRepositoryDraft() {
  return use(RepositoryDraftContext);
}
