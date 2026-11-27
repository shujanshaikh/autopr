import { isRecord } from "./is-record";

/** Path of a project's web API route; `suffix` carries a sub-route or query string. */
export function projectApi(projectId: string, suffix = "") {
  return `/api/project/${encodeURIComponent(projectId)}${suffix}`;
}

/** Path of a thread's web API route; `suffix` carries a sub-route or query string. */
export function threadApi(projectId: string, threadId: string, suffix = "") {
  return projectApi(projectId, `/thread/${encodeURIComponent(threadId)}${suffix}`);
}

/**
 * Reads the message from any error body the web routes return:
 * `{ error: string }`, `{ error: { code, message } }`, `{ code, error }` or `{ message }`.
 */
export function responseErrorMessage(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  if (typeof body.error === "string" && body.error) return body.error;
  if (isRecord(body.error) && typeof body.error.message === "string" && body.error.message) {
    return body.error.message;
  }
  if (typeof body.message === "string" && body.message) return body.message;
  return undefined;
}
