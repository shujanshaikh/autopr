// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Effect, Layer, ManagedRuntime } from "effect";
import { KeyValueStore } from "effect/persistence";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { WebApi } from "../api/WebApi";
import { RuntimeProvider, type AppRuntime } from "../runtime";
import { Preferences } from "../storage/Preferences";
import { ThreadStorage } from "../storage/ThreadStorage";
import type { FakeRequest } from "../testing/fakeWeb";
import { layerTestSession, sessionJson, TestKeychain } from "../testing/session";
import { AuthProvider, useAuth } from "./AuthProvider";
import { SESSION_KEY } from "./Session";

vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-web-browser", () => ({}));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

let auth: ReturnType<typeof useAuth> | null = null;

function AuthProbe() {
  auth = useAuth();
  return null;
}

/** The app's services on a fake device and web app, signed in as user A. */
function testRuntime() {
  const keychain = new TestKeychain();
  keychain.items.set(SESSION_KEY, JSON.stringify(sessionJson("a")));
  const requests: FakeRequest[] = [];
  const layer = Layer.mergeAll(
    WebApi.layer,
    Layer.mergeAll(ThreadStorage.layer, Preferences.layer).pipe(Layer.provide(KeyValueStore.layerMemory)),
  ).pipe(Layer.provideMerge(layerTestSession({
    keychain,
    handler: (request) => {
      requests.push(request);
      return Effect.succeed(Response.json({ success: true }));
    },
  })));
  const runtime: AppRuntime = ManagedRuntime.make(layer);
  return { keychain, requests, runtime };
}

describe("AuthProvider", () => {
  afterEach(() => {
    cleanup();
    auth = null;
  });

  it("mirrors the session service and signs out through it", async () => {
    const { keychain, requests, runtime } = testRuntime();
    render(
      <RuntimeProvider runtime={runtime}>
        <AuthProvider>
          <AuthProbe />
        </AuthProvider>
      </RuntimeProvider>,
    );
    expect(auth?.isLoading).toBe(true);

    await waitFor(() => expect(auth?.isLoading).toBe(false));
    expect(auth?.session?.user.id).toBe("user-a");
    await expect(auth!.getAccessToken()).resolves.toBe("access-token-a");

    await act(async () => {
      await auth!.signOut();
    });
    await waitFor(() => expect(auth?.session).toBeNull());
    expect(auth?.authError).toBeNull();
    await expect(auth!.getAccessToken()).resolves.toBeNull();
    expect(keychain.storedSession()).toBeUndefined();
    expect(requests.map((request) => request.body)).toEqual([{ action: "logout" }]);
  });
});
