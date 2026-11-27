import type { PromptFilePart } from "@autopr/shared/prompt-file-part";

export type RootStackParamList = {
  Projects: undefined;
  Project: { projectId: string; title?: string; focusComposer?: boolean };
  NewTask: undefined;
  Thread: {
    projectId: string;
    threadId: string;
    title?: string;
    initialPrompt?: string;
    initialFiles?: PromptFilePart[];
    /** Review context from ChangesScreen, appended to the composer once. */
    reviewDraft?: string;
  };
  Changes: { projectId: string; threadId: string; title?: string };
  GitActions: { projectId: string; threadId: string; title?: string };
  GitCommit: { projectId: string; threadId: string; title?: string };
  Terminal: { projectId: string; threadId: string; title?: string };
  Environment: { projectId: string; title?: string };
  Branches: {
    projectId: string;
    owner: string;
    repo: string;
    currentBranch: string;
  };
  PullRequests: { projectId: string; title?: string };
  AddProject: undefined;
  Settings: undefined;
};
