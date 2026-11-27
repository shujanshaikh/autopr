import { threadApi } from "@autopr/shared/web-api";
import { fetchJson } from "#/lib/fetch-json";

export async function deleteThreadWithCleanup(projectId: string, threadId: string) {
  return fetchJson<{ projectId: string; threadId: string }>(
    threadApi(projectId, threadId),
    { method: "DELETE", errorMessage: "Could not safely delete the thread." },
  );
}
