import { Clock, Duration, Effect, Option, Schema } from "effect";
import { HttpClient } from "effect/http";

const PREVIEW_PROBE_TIMEOUT = Duration.seconds(3);
const PREVIEW_ROUTE_TIMEOUT_MS = 15_000;
const PREVIEW_ROUTE_RETRY_DELAYS_MS = [0, 250, 500, 1_000, 2_000, 3_000, 4_000] as const;

/** Appends a service route without discarding a signed preview token path. */
export function previewWebsocketUrl(value: string, route: string): string {
  const url = new URL(value);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const basePath = url.pathname.replace(/\/$/, "");
  const childPath = route.replace(/^\/+/, "");
  url.pathname = `${basePath}/${childPath}`;
  url.hash = "";
  return url.toString();
}

/** The provider's preview proxy never answered with a usable status. */
export class PreviewRouteUnreachable extends Schema.TaggedError<PreviewRouteUnreachable>()("PreviewRouteUnreachable", {
  lastStatus: Schema.optional(Schema.Number),
}) {
  override get message() {
    const detail = this.lastStatus === undefined ? "connection failed" : `HTTP ${this.lastStatus}`;
    return `Sandbox desktop preview route did not become reachable: ${detail}.`;
  }
}

const isReachable = (status: number) =>
  status >= 200 && status < 500 && status !== 401 && status !== 403 && status !== 429;

/**
 * Waits until the provider's public preview proxy can reach the sandbox port. A
 * local listening socket is not enough because the proxy route converges
 * separately after a sandbox or desktop process starts.
 */
export const waitForPreviewRoute = Effect.fnUntraced(function* (
  url: string,
  options: { retryDelaysMs?: readonly number[]; timeoutMs?: number } = {},
) {
  // Scoped, so the unread page body is released after each probe.
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  // The proxy can refuse connections while its sandbox route converges.
  const probe = client.get(url, { headers: { Accept: "text/html" } }).pipe(
    Effect.map((response) => response.status),
    Effect.timeoutOption(PREVIEW_PROBE_TIMEOUT),
    Effect.catch(() => Effect.succeedNone),
    Effect.scoped,
  );
  const deadline = (yield* Clock.currentTimeMillis) + (options.timeoutMs ?? PREVIEW_ROUTE_TIMEOUT_MS);
  let lastStatus: number | undefined;

  for (const retryDelayMs of options.retryDelaysMs ?? PREVIEW_ROUTE_RETRY_DELAYS_MS) {
    if ((yield* Clock.currentTimeMillis) + retryDelayMs > deadline) break;
    yield* Effect.sleep(retryDelayMs);
    const status = yield* probe;
    if (Option.isSome(status)) {
      lastStatus = status.value;
      if (isReachable(status.value)) return;
    }
    if ((yield* Clock.currentTimeMillis) >= deadline) break;
  }

  return yield* new PreviewRouteUnreachable({ lastStatus });
});
