import { responseErrorMessage, threadApi } from "@autopr/shared/web-api";
import { isRetryableStatus } from "@autopr/shared/retryable-status";
import { DEFAULT_THREAD_TITLE, isTemporaryThreadFeatureBranch } from "@autopr/backend/convex/lib/threadWorktree";


export class ThreadTitleRequestError extends Error {
  readonly retryable: boolean;
  readonly machinePreparing: boolean;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ThreadTitleRequestError";
    this.retryable = isRetryableStatus(status);
    this.machinePreparing = code === "THREAD_MACHINE_PREPARING";
  }
}

export function shouldRequestThreadMetadata(options: {
  title?: string;
  featureBranch?: string;
  threadId: string;
  worktreeStatus?: "pending" | "provisioning" | "ready" | "failed" | "cleaned";
}) {
  if (options.title === DEFAULT_THREAD_TITLE) return true;
  return options.worktreeStatus === "ready"
    && isTemporaryThreadFeatureBranch(options.featureBranch, options.threadId);
}

export async function requestGeneratedThreadTitle(options: {
  projectId: string;
  threadId: string;
  signal?: AbortSignal;
} & (
  | { message: string; regenerate?: false }
  | { regenerate: true }
)) {
  const response = await fetch(
    threadApi(options.projectId, options.threadId),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(options.regenerate
        ? { action: "regenerate_title" }
        : { action: "generate_title", message: options.message }),
      signal: options.signal,
    },
  );
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const code = payload !== null && typeof payload === "object" && "code" in payload && typeof payload.code === "string" ? payload.code : undefined;
    throw new ThreadTitleRequestError(
      responseErrorMessage(payload) ?? `Thread title generation failed with status ${response.status}.`,
      response.status,
      code,
    );
  }

  const payload = await response.json().catch(() => null) as {
    title?: string;
    updated?: boolean;
  } | null;

  if (!payload?.title) {
    throw new Error("Thread title generation returned no title.");
  }

  return payload;
}
