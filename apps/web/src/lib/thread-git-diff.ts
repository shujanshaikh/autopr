import { fetchJson } from "#/lib/fetch-json";

export type ThreadGitFileDiff = {
  file: string;
  patch: string;
  patchOmitted: boolean;
  status: "added" | "deleted" | "modified";
};

export async function fetchThreadGitFileDiff(options: {
  projectId: string;
  threadId: string;
  file: string;
}) {
  const errorMessage = "Could not open the file diff.";
  const body = await fetchJson<{ diff?: ThreadGitFileDiff }>(
    `/api/project/${encodeURIComponent(options.projectId)}`
      + `/thread/${encodeURIComponent(options.threadId)}`
      + `?gitDiff=${encodeURIComponent(options.file)}`,
    { errorMessage },
  );
  if (!body.diff) throw new Error(errorMessage);
  return body.diff;
}
