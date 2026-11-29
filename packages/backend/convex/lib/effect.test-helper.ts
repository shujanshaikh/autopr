import {
  SandboxError,
  SandboxRefused,
  Sandboxes,
  type SandboxHandle,
  type SdkSandboxHandle,
} from "@autopr/agent/sandbox";
import { getFunctionName } from "convex/server";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { vi } from "vite-plus/test";

import type { ActionCtx } from "../_generated/server";
import { ActionContext } from "./action";
import { BoatOAuth, BoatOAuthError } from "./boatOAuth";
import { ConvexAuth } from "./functions";

type Reference = Parameters<typeof getFunctionName>[0];
type Handler = (name: string, args: Record<string, unknown>) => unknown;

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

export const actionContext = (ctx: ReturnType<typeof fakeActionCtx>) => Layer.mergeAll(
  Layer.succeed(ActionContext, { ctx: ctx as unknown as ActionCtx }),
  Layer.succeed(ConvexAuth, { auth: ctx.auth as unknown as ConvexAuth["Service"]["auth"] }),
);

export const mutationNames = (ctx: ReturnType<typeof fakeActionCtx>) =>
  ctx.runMutation.mock.calls.map(([reference]) => getFunctionName(reference));

export const testConfig = (env: Record<string, string> = {}) => ConfigProvider.layer(ConfigProvider.fromUnknown(env));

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
  Effect.fail(new SandboxError({ reason: new SandboxRefused({ message: `${operation} is not faked.` }) }));

export function fakeHandle(options: { id?: string; name?: string; labels?: Record<string, string> } = {}) {
  return {
    id: options.id ?? "sandbox-1",
    name: options.name,
    labels: options.labels ?? {},
    keepAlive: Effect.void,
    attach: notFaked("attach"),
  } satisfies SandboxHandle;
}

export function fakeSandboxes(options: {
  handle?: SandboxHandle;
  sdk?: Partial<SdkSandboxHandle>;
  overrides?: Partial<Sandboxes["Service"]>;
} = {}) {
  const handle = options.handle ?? fakeHandle();
  const connect = vi.fn(() => Effect.succeed({ sandbox: handle, sdk: options.sdk as SdkSandboxHandle }));
  const start = vi.fn(() => Effect.succeed(handle));
  const layer = Layer.succeed(Sandboxes, Sandboxes.of({
    create: () => notFaked("create"),
    start,
    status: () => notFaked("status"),
    inspect: () => notFaked("inspect"),
    delete: () => notFaked("delete"),
    fork: () => notFaked("fork"),
    connect,
    session: () => notFaked("session"),
    snapshot: () => notFaked("snapshot"),
    deleteSnapshot: () => notFaked("deleteSnapshot"),
    streamUrl: () => notFaked("streamUrl"),
    hostPort: () => notFaked("hostPort"),
    usage: () => notFaked("usage"),
    ...options.overrides,
  }));
  return { layer, connect, start };
}

const boatNotFaked = (operation: string) => Effect.fail(new BoatOAuthError({ message: `${operation} is not faked.`, revoked: false }));

export const fakeBoatOAuth = (overrides: Partial<BoatOAuth["Service"]> = {}) =>
  Layer.succeed(BoatOAuth, BoatOAuth.of({
    authorizationUrl: () => boatNotFaked("authorizationUrl"),
    exchangeCode: () => boatNotFaked("exchangeCode"),
    refresh: () => boatNotFaked("refresh"),
    revoke: () => boatNotFaked("revoke"),
    profile: () => boatNotFaked("profile"),
    ...overrides,
  }));
