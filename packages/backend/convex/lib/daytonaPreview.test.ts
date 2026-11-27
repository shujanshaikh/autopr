import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { previewWebsocketUrl, waitForPreviewRoute } from "./daytonaPreview";
import { fakeHttpClient } from "./effect.test-helper";

describe("Daytona preview routing", () => {
  it("preserves a signed token path when adding the WebSocket route", () => {
    expect(previewWebsocketUrl(
      "https://6080-sandbox.proxy.daytona.work/signed-token/?expires=123",
      "/websockify",
    )).toBe(
      "wss://6080-sandbox.proxy.daytona.work/signed-token/websockify?expires=123",
    );
  });

  it.effect("waits for Daytona's public route instead of trusting only the VM port", () => Effect.gen(function* () {
    const answers: Array<() => Response> = [
      () => new Response(null, { status: 503 }),
      () => { throw new TypeError("connection closed"); },
      () => new Response("ok", { status: 200 }),
    ];
    let probes = 0;
    yield* waitForPreviewRoute("https://desktop.test", { retryDelaysMs: [0, 0, 0] }).pipe(
      Effect.provide(fakeHttpClient(() => answers[probes++]!())),
    );
    expect(probes).toBe(3);
  }));

  it.effect("rejects a signed route that never becomes reachable", () => Effect.gen(function* () {
    const error = yield* waitForPreviewRoute("https://desktop.test", { retryDelaysMs: [0, 0] }).pipe(
      Effect.provide(fakeHttpClient(() => new Response(null, { status: 503 }))),
      Effect.flip,
    );
    expect(error.message).toContain("HTTP 503");
  }));
});
