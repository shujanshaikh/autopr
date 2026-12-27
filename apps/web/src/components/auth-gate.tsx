import { Unauthenticated, useConvexAuth } from "convex/react";
import { useDeferredValue, useEffect, useState, type ReactNode } from "react";

import { savedData, SavedDataShown, useSavedDataAfterFrame } from "#/lib/saved-data";
import { useSignedIn } from "#/lib/signed-in";

function SignInRedirect() {
  useEffect(() => {
    void savedData.forget();
    const returnTo = `${window.location.pathname}${window.location.search}`;
    window.location.replace(`/api/auth/sign-in?returnTo=${encodeURIComponent(returnTo)}`);
  }, []);

  return null;
}

export function AuthGate({ children }: { children: ReactNode }) {
  useState(() => savedData.start());
  const { isAuthenticated } = useConvexAuth();
  const signedIn = useSignedIn();
  const started = useDeferredValue(signedIn, false);
  const frameShown = isAuthenticated || (signedIn && started);
  const savedDataShown = useSavedDataAfterFrame(frameShown);
  return (
    <SavedDataShown value={savedDataShown}>
      {frameShown ? children : null}
      <Unauthenticated>
        <SignInRedirect />
      </Unauthenticated>
    </SavedDataShown>
  );
}
