/**
 * A `fetch` bound to `sourceRequest`'s session cookie and origin that routes
 * every call through `handle` (the `/api/chatgpt/*` handler run at the app's
 * edge), so callers such as an AI SDK provider never see raw tokens.
 */
export function makeProxyFetch(sourceRequest: Request, handle: (request: Request) => Promise<Response>): typeof fetch {
  const baseUrl = new URL(sourceRequest.url);
  const cookie = sourceRequest.headers.get("cookie");
  const origin = sourceRequest.headers.get("origin") ?? baseUrl.origin;

  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const inputRequest = input instanceof Request ? input : undefined;
    const url = new URL(input instanceof Request ? input.url : typeof input === "string" ? input : input.href, baseUrl.origin);
    const method = init?.method ?? inputRequest?.method ?? "GET";
    const headers = new Headers(inputRequest?.headers);
    if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    if (cookie) headers.set("cookie", cookie);
    if (!headers.has("origin")) headers.set("origin", origin);

    let body: BodyInit | undefined;
    if (method !== "GET" && method !== "HEAD") {
      body = init?.body ?? (inputRequest?.body ? await inputRequest.clone().text() : undefined);
    }

    return handle(
      new Request(url.toString(), { method, headers, body, signal: init?.signal ?? inputRequest?.signal }),
    );
  }) as typeof fetch;
}
