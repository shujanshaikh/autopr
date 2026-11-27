import { Authenticated, Unauthenticated } from "convex/react";
import { useEffect, type ReactNode } from "react";

function SignInRedirect() {
  useEffect(() => {
    const returnTo = `${window.location.pathname}${window.location.search}`;
    window.location.replace(`/api/auth/sign-in?returnTo=${encodeURIComponent(returnTo)}`);
  }, []);

  return null;
}

/** Renders children for signed-in users and sends everyone else to sign in, then back here. */
export function AuthGate({ children }: { children: ReactNode }) {
  return (
    <>
      <Authenticated>{children}</Authenticated>
      <Unauthenticated>
        <SignInRedirect />
      </Unauthenticated>
    </>
  );
}
