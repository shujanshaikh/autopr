import { threadApi } from "@autopr/shared/web-api";
import { fetchJson } from "#/lib/fetch-json";
import type { ThreadGitFileDiff } from "#/lib/thread-git-status-server";

export async function fetchThreadGitFileDiff(options: {
  projectId: string;
  threadId: string;
  file: string;
}) {
  const errorMessage = "Could not open the file diff.";
  const body = await fetchJson<{ diff?: ThreadGitFileDiff }>(
    threadApi(options.projectId, options.threadId, `?gitDiff=${encodeURIComponent(options.file)}`),
    { errorMessage },
  );
  if (!body.diff) throw new Error(errorMessage);
  return body.diff;
}

export async function fetchThreadBranchDiff(options: { projectId: string; threadId: string }) {
  const errorMessage = "Could not load the branch diff.";
  const body = await fetchJson<{ files?: ThreadGitFileDiff[] }>(
    threadApi(options.projectId, options.threadId, "?branchDiff=1"),
    { errorMessage },
  );
  if (!body.files) throw new Error(errorMessage);
  return body.files;
}
