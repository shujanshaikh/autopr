import { Effect, Option, Redacted, Stream } from "effect";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import { useAppRuntime } from "../runtime";
import { Session, type AuthState } from "./Session";

type AuthContextValue = {
  session: AuthState["session"];
  isLoading: boolean;
  authError: string | null;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  /** The access token for Convex; null when signed out or when the refresh failed. */
  getAccessToken: (forceRefresh?: boolean) => Promise<string | null>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

const initialState: AuthState = { loading: true, session: null, error: null };

/** Mirrors the `Session` service into React. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const runtime = useAppRuntime();
  const [state, setState] = useState(initialState);

  useEffect(() => {
    const fiber = runtime.runFork(Session.use((session) =>
      Stream.runForEach(session.changes, (next) => Effect.sync(() => setState(next)))));
    return () => {
      fiber.interruptUnsafe();
    };
  }, [runtime]);

  const signIn = useCallback(() => runtime.runPromise(Session.use((session) => session.signIn)), [runtime]);
  const signOut = useCallback(() => runtime.runPromise(Session.use((session) => session.signOut)), [runtime]);
  const getAccessToken = useCallback(
    (forceRefresh = false) =>
      runtime.runPromise(Session.use((session) => session.accessToken(forceRefresh)).pipe(
        Effect.map(Option.match({ onNone: () => null, onSome: Redacted.value })),
      )),
    [runtime],
  );

  const value = useMemo<AuthContextValue>(
    () => ({ session: state.session, isLoading: state.loading, authError: state.error, signIn, signOut, getAccessToken }),
    [getAccessToken, signIn, signOut, state],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used inside AuthProvider.");
  return context;
}
