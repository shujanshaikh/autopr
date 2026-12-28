import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { useConvexAuth } from "convex/react";

export function useSignedIn() {
  const { loading, user } = useAuth();
  const { isAuthenticated, isLoading } = useConvexAuth();
  return isAuthenticated || (isLoading && !loading && user !== null);
}
