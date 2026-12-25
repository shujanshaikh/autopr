import { createIsomorphicFn } from "@tanstack/react-start";
import { getAuthAction } from "@workos/authkit-tanstack-react-start";

const loadInitialAuth = createIsomorphicFn()
  .server(async () => {
    const auth = await getAuthAction();
    return auth.user ? { initialAuth: auth } : undefined;
  })
  .client(() => undefined);

export const signedInPage = {
  loader: () => loadInitialAuth(),
  gcTime: 0,
  headers: () => ({ "Cache-Control": "private, no-store" }),
};
