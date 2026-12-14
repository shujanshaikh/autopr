import { threadApi } from "@autopr/shared/web-api";
import { fetchJson } from "#/lib/fetch-json";
import { encodeThreadDiffScope, type ThreadDiffScope } from "@autopr/shared/thread-diff";
import type { ThreadDiff, ThreadDiffRead, ThreadGitFileDiff } from "#/lib/thread-git-status-server";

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

export async function fetchThreadDiff(options: {
  projectId: string;
  threadId: string;
  scope: ThreadDiffScope;
  since?: string;
}): Promise<ThreadDiffRead> {
  const errorMessage = "Could not load the diff.";
  const scope = encodeURIComponent(encodeThreadDiffScope(options.scope));
  const since = options.since ? `&since=${encodeURIComponent(options.since)}` : "";
  const body = await fetchJson<Partial<ThreadDiff> & { hash?: string; unchanged?: boolean }>(
    threadApi(options.projectId, options.threadId, `?branchDiff=1&scope=${scope}${since}`),
    { errorMessage },
  );
  if (!body.hash) throw new Error(errorMessage);
  if (body.unchanged) return { hash: body.hash, unchanged: true };
  if (!body.files) throw new Error(errorMessage);
  return { hash: body.hash, files: body.files, commits: body.commits ?? [], turns: body.turns ?? [] };
}
