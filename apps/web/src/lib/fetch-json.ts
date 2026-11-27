import { responseErrorMessage } from "@autopr/shared/web-api";

export class FetchJsonError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "FetchJsonError";
  }
}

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
