import { isRecord } from "#/lib/is-record";

/**
 * Reads the message from any error body our routes return:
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
