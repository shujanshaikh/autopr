import {
  E2BSandboxes,
  SandboxError,
  SandboxRefused,
  Sandboxes,
  type SandboxDesktop,
  type SandboxHandle,
  type SdkSandboxHandle,
} from "@autopr/agent/sandbox";
import { getFunctionName } from "convex/server";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { vi } from "vite-plus/test";

import type { ActionCtx } from "../_generated/server";
import { ActionContext } from "./action";

type Reference = Parameters<typeof getFunctionName>[0];
type Handler = (name: string, args: Record<string, unknown>) => unknown;

/**
 * A Convex action `ctx` whose `runQuery`, `runMutation`, and `runAction`
 * answer through `handle` by function name, such as `"projects:removeInternal"`.
 */
export function fakeActionCtx(handle: Handler = () => null, subject: string | null = "author-1") {
  const call = (reference: Reference, args: Record<string, unknown> = {}) =>
    Promise.resolve().then(() => handle(getFunctionName(reference), args));
  return {
    auth: { getUserIdentity: async () => (subject ? { subject } : null) },
    runQuery: vi.fn(call),
    runMutation: vi.fn(call),
    runAction: vi.fn(call),
    scheduler: { runAfter: vi.fn(async () => null) },
  };
}

/** Provides `ctx` as the running action. */
export const actionContext = (ctx: ReturnType<typeof fakeActionCtx>) =>
  Layer.succeed(ActionContext, { ctx: ctx as unknown as ActionCtx });

/** Function names `ctx.runMutation` was called with, in order. */
export const mutationNames = (ctx: ReturnType<typeof fakeActionCtx>) =>
  ctx.runMutation.mock.calls.map(([reference]) => getFunctionName(reference));

/** Reads `env` instead of the process environment. */
export const testConfig = (env: Record<string, string> = {}) => ConfigProvider.layer(ConfigProvider.fromUnknown(env));

/** An `HttpClient` that answers with `respond`; a thrown error is a transport failure. */
export function fakeHttpClient(
  respond: (url: URL, request: HttpClientRequest.HttpClientRequest) => Response | Promise<Response>,
) {
  return Layer.succeed(HttpClient.HttpClient, HttpClient.make((request, url) =>
    Effect.tryPromise({
      try: async () => HttpClientResponse.fromWeb(request, await respond(url, request)),
      catch: (cause) => new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) }),
    })));
}

const notFaked = (operation: string) =>
  Effect.fail(new SandboxError({ provider: "test", reason: new SandboxRefused({ message: `${operation} is not faked.` }) }));

/** A started sandbox handle with `desktop` and `labels`. */
export function fakeHandle(options: { provider?: SandboxHandle["provider"]; desktop?: SandboxDesktop; labels?: Record<string, string> } = {}) {
  return {
    provider: options.provider ?? "daytona",
    id: "sandbox-1",
    name: undefined,
    snapshot: undefined,
    labels: options.labels ?? {},
    desktop: options.desktop,
    nativeShell: {
      exec: () => notFaked("exec"),
      writeFile: () => notFaked("writeFile"),
      removeDirectory: () => notFaked("removeDirectory"),
    },
    attach: notFaked("attach"),
  } satisfies SandboxHandle;
}

/** `Sandboxes` whose `start` returns `handle` and whose `connect` attaches `sdk`; anything else fails. */
export function fakeSandboxes(options: { handle?: SandboxHandle; sdk?: Partial<SdkSandboxHandle> } = {}) {
  const handle = options.handle ?? fakeHandle();
  const connect = vi.fn(() => Effect.succeed({ sandbox: handle, sdk: options.sdk as SdkSandboxHandle }));
  const start = vi.fn(() => Effect.succeed(handle));
  const layer = Layer.succeed(Sandboxes, Sandboxes.of({
    create: () => notFaked("create"),
    start,
    stop: () => notFaked("stop"),
    status: () => notFaked("status"),
    inspect: () => notFaked("inspect"),
    delete: () => notFaked("delete"),
    connect,
    session: () => notFaked("session"),
  }));
  return { layer, connect, start };
}

/** `E2BSandboxes` that only answers `info`. */
export const fakeE2BSandboxes = (info: E2BSandboxes["Service"]["info"]) =>
  Layer.succeed(E2BSandboxes, { info } as unknown as E2BSandboxes["Service"]);
