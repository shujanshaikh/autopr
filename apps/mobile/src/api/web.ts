import { mobileConfig } from "../config";

type ErrorBody = {
  error?: string | { message?: string };
  message?: string;
};

export type WebRequestInit = RequestInit & {
  /** Milliseconds before the request is aborted; `null` waits for as long as the server holds it open. */
  timeoutMs?: number | null;
};

export class WebRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "WebRequestError";
  }
}

export function projectApi(projectId: string, suffix = "") {
  return `/api/project/${encodeURIComponent(projectId)}${suffix}`;
}

export function threadApi(projectId: string, threadId: string, suffix = "") {
  return projectApi(projectId, `/thread/${encodeURIComponent(threadId)}${suffix}`);
}

function errorMessage(body: ErrorBody | null, status: number) {
  if (typeof body?.error === "string") return body.error;
  if (body?.error && typeof body.error.message === "string") return body.error.message;
  if (typeof body?.message === "string") return body.message;
  return `Request failed (${status}).`;
}

/** Reads a failed response's `{error}`, `{error:{message}}` or `{message}` body into one error. */
export async function responseError(response: Response) {
  const body = (await response.json().catch(() => null)) as ErrorBody | null;
  return new WebRequestError(errorMessage(body, response.status), response.status);
}

export async function webRequest<T>(
  path: string,
  accessToken: string | null,
  { timeoutMs = 30_000, ...init }: WebRequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);

  const timeoutSignal = timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs);
  const signals = [init.signal, timeoutSignal].filter((signal) => signal != null);
  let response: Response;
  try {
    response = await fetch(`${mobileConfig.webUrl}${path}`, {
      ...init,
      headers,
      signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    });
  } catch (error) {
    if (timeoutSignal?.aborted && !init.signal?.aborted) {
      throw new WebRequestError("The request timed out. Try again.", 408);
    }
    throw error;
  }
  if (!response.ok) throw await responseError(response);
  return await response.json() as T;
}
