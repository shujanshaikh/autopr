import { createIsomorphicFn } from "@tanstack/react-start";
import { getAuthAction } from "@workos/authkit-tanstack-react-start";

type InitialAuth = Awaited<ReturnType<typeof getAuthAction>>;

const loadInitialAuth = createIsomorphicFn()
  .server(async () => {
    const { user } = await getAuthAction();
    if (!user) return undefined;
    const { id, email, firstName, lastName, profilePictureUrl } = user;
    return { initialAuth: { user: { id, email, firstName, lastName, profilePictureUrl } } as InitialAuth };
  })
  .client(() => undefined);

export const signedInPage = {
  loader: () => loadInitialAuth(),
  gcTime: 0,
  headers: () => ({ "Cache-Control": "private, no-store" }),
};
