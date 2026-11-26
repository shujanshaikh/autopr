import { responseErrorMessage } from "@autopr/shared/web-api";

/** Thrown by fetchJson for a non-2xx response. */
export class FetchJsonError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "FetchJsonError";
  }
}

/**
 * Fetches a JSON route. A non-2xx response throws a FetchJsonError with the
 * server's error message, or `errorMessage` when the body has none.
 */
export async function fetchJson<T>(
  input: string,
  { errorMessage = "Request failed.", ...init }: RequestInit & { errorMessage?: string } = {},
): Promise<T> {
  const response = await fetch(input, init);
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new FetchJsonError(responseErrorMessage(body) ?? errorMessage, response.status);
  }
  return body as T;
}
