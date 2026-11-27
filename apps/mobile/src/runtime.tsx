import { Layer, ManagedRuntime } from "effect";
import { FetchHttpClient } from "effect/http";
import { fetch as expoFetch } from "expo/fetch";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { WebApi } from "./api/WebApi";
import { AuthBrowser } from "./auth/AuthBrowser";
import { SecureStorage } from "./auth/SecureStorage";
import { Session } from "./auth/Session";
import { layerAsyncStorage } from "./storage/asyncStorage";
import { Preferences } from "./storage/Preferences";
import { ThreadStorage } from "./storage/ThreadStorage";

const HttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.Fetch)(expoFetch as unknown as typeof globalThis.fetch)),
);

const SessionLive = Session.layer.pipe(Layer.provide(Layer.mergeAll(SecureStorage.layer, AuthBrowser.layer, HttpClientLive)));

export const AppLayer = Layer.mergeAll(
  WebApi.layer.pipe(Layer.provide(HttpClientLive)),
  Layer.mergeAll(ThreadStorage.layer, Preferences.layer).pipe(Layer.provide(layerAsyncStorage)),
).pipe(Layer.provideMerge(SessionLive));

export type AppServices = Layer.Success<typeof AppLayer>;
export type AppRuntime = ManagedRuntime.ManagedRuntime<AppServices, never>;

const RuntimeContext = createContext<AppRuntime | null>(null);

export function RuntimeProvider({ runtime, children }: { runtime?: AppRuntime; children: ReactNode }) {
  const [value] = useState(() => runtime ?? ManagedRuntime.make(AppLayer));
  useEffect(() => () => {
    void value.dispose();
  }, [value]);
  return <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>;
}

export function useAppRuntime() {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error("useAppRuntime must be used inside RuntimeProvider.");
  return runtime;
}
