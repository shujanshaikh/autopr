import { responseErrorMessage } from "@autopr/shared/web-api";

import { mobileConfig } from "../config";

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

/** Reads a failed response's error body into one error. */
export async function responseError(response: Response) {
  const body: unknown = await response.json().catch(() => null);
  return new WebRequestError(responseErrorMessage(body) ?? `Request failed (${response.status}).`, response.status);
}

type WebFetch = (path: string, init: RequestInit) => Promise<Response>;

const anonymousFetch: WebFetch = async (path, init) => await fetch(`${mobileConfig.webUrl}${path}`, init);

/** JSON request to the web app; `send` is the transport, e.g. AuthProvider's signed-in fetch. */
export async function webRequest<T>(
  path: string,
  { timeoutMs = 30_000, ...init }: WebRequestInit = {},
  send: WebFetch = anonymousFetch,
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const timeoutSignal = timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs);
  const signals = [init.signal, timeoutSignal].filter((signal) => signal != null);
  let response: Response;
  try {
    response = await send(path, {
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
