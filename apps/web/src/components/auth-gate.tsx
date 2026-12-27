import { Unauthenticated, useConvexAuth } from "convex/react";
import { useDeferredValue, useEffect, type ReactNode } from "react";

import { useSignedIn } from "#/lib/signed-in";

function SignInRedirect() {
  useEffect(() => {
    const returnTo = `${window.location.pathname}${window.location.search}`;
    window.location.replace(`/api/auth/sign-in?returnTo=${encodeURIComponent(returnTo)}`);
  }, []);

  return null;
}

export function AuthGate({ children }: { children: ReactNode }) {
  const { isAuthenticated } = useConvexAuth();
  const signedIn = useSignedIn();
  const started = useDeferredValue(signedIn, false);
  return (
    <>
      {isAuthenticated || (signedIn && started) ? children : null}
      <Unauthenticated>
        <SignInRedirect />
      </Unauthenticated>
    </>
  );
}
