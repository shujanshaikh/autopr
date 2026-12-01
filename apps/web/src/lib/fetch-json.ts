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
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => ({}));
    throw new FetchJsonError(responseErrorMessage(body) ?? errorMessage, response.status);
  }
  return (await response.json().catch(() => ({}))) as T;
}
