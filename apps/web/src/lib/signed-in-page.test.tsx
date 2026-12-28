import { createRequestHandler, renderRouterToString, RouterServer } from "@tanstack/react-router/ssr/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ signedIn: true, initialAuth: [] as unknown[] }));
const session = vi.hoisted(() => ({
  user: {
    id: "user-1",
    email: "ada@example.com",
    firstName: "Ada",
    lastName: "Lovelace",
    profilePictureUrl: null,
    externalId: "private-external-id",
    metadata: { note: "private-metadata" },
  },
  sessionId: "private-session",
  organizationId: "private-organization",
  roles: ["private-role"],
  permissions: ["private-permission"],
}));

vi.stubEnv("VITE_CONVEX_URL", "https://autopr-test.convex.cloud");
vi.mock("@workos/authkit-tanstack-react-start", async (importOriginal) => ({
  ...await importOriginal<typeof import("@workos/authkit-tanstack-react-start")>(),
  getAuth: async () => mocks.signedIn ? { ...session, accessToken: "secret-access-token" } : { user: null },
  getAuthAction: async () => mocks.signedIn ? session : { user: null },
}));
vi.mock("@workos/authkit-tanstack-react-start/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@workos/authkit-tanstack-react-start/client")>();
  return {
    ...original,
    AuthKitProvider: (props: Parameters<typeof original.AuthKitProvider>[0]) => {
      mocks.initialAuth.push(props.initialAuth);
      return <original.AuthKitProvider {...props} />;
    },
  };
});

const { getRouter } = await import("../router");

async function load(path: string) {
  const handler = createRequestHandler({ createRouter: getRouter, request: new Request(`https://autopr.test${path}`) });
  const response = await handler(({ router, responseHeaders }) =>
    renderRouterToString({ router, responseHeaders, children: <RouterServer router={router} /> }));
  return { html: await response.text(), status: response.status, cacheControl: response.headers.get("cache-control") };
}

beforeEach(() => {
  mocks.signedIn = true;
  mocks.initialAuth = [];
});

it.each(["/dashboard", "/project/p1", "/project/p1/pulls", "/project/p1/thread/t1"])(
  "%s hands the page only what it shows of the signed-in user, and forbids storing it",
  async (path) => {
    const { html, cacheControl } = await load(path);
    const { id, email, firstName, lastName, profilePictureUrl } = session.user;
    expect(mocks.initialAuth).toEqual([{ user: { id, email, firstName, lastName, profilePictureUrl } }]);
    expect(html).toContain("ada@example.com");
    expect(html).not.toMatch(/secret-access-token|private-/);
    expect(cacheControl).toBe("private, no-store");
  },
);

it("leaves a signed-out visitor to the browser's own session request", async () => {
  mocks.signedIn = false;
  const { html, cacheControl } = await load("/dashboard");
  expect(mocks.initialAuth).toEqual([undefined]);
  expect(html).not.toContain("initialAuth");
  expect(cacheControl).toBe("private, no-store");
});

it.each([["/", 200], ["/nope", 404], ["/project/p1/nope/x", 404]])("%s carries no user", async (path, status) => {
  const page = await load(path);
  expect(page.status).toBe(status);
  expect(page.html).not.toMatch(/ada@example\.com|user-1|private-/);
  expect(mocks.initialAuth.filter(Boolean)).toEqual([]);
});
