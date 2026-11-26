import { fetchJson } from "#/lib/fetch-json";

export async function deleteThreadWithCleanup(projectId: string, threadId: string) {
  return fetchJson<{ projectId: string; threadId: string }>(
    `/api/project/${encodeURIComponent(projectId)}/thread/${encodeURIComponent(threadId)}`,
    { method: "DELETE", errorMessage: "Could not safely delete the thread." },
  );
}
