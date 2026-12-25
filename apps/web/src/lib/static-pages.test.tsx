import { createRequestHandler, renderRouterToString, RouterServer } from "@tanstack/react-router/ssr/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { staticPages } from "./static-pages";

const mocks = vi.hoisted(() => ({ signedIn: false, broken: false }));
const session = vi.hoisted(() => ({
  user: { id: "user-1", firstName: "Ada", email: "ada@example.com" },
  sessionId: "session-1",
}));

vi.stubEnv("VITE_CONVEX_URL", "https://autopr-test.convex.cloud");
vi.mock("@workos/authkit-tanstack-react-start", async (importOriginal) => ({
  ...await importOriginal<typeof import("@workos/authkit-tanstack-react-start")>(),
  getAuth: async () => mocks.signedIn ? { ...session, accessToken: "secret-access-token" } : { user: null },
  getAuthAction: async () => mocks.signedIn ? session : { user: null },
}));
vi.mock("#/components/landing/landing-page", async (importOriginal) => {
  const { LandingPage } = await importOriginal<typeof import("#/components/landing/landing-page")>();
  return {
    LandingPage: () => {
      if (mocks.broken) throw new Error("landing page is broken");
      return <LandingPage />;
    },
  };
});

const { getRouter } = await import("../router");

async function load(path: string) {
  const handler = createRequestHandler({
    createRouter: getRouter,
    request: new Request(`https://autopr.test${path}`, mocks.signedIn ? { headers: { cookie: "wos-session=sealed" } } : {}),
  });
  const response = await handler(({ router, responseHeaders }) =>
    renderRouterToString({ router, responseHeaders, children: <RouterServer router={router} /> }));
  return {
    html: (await response.text()).replace(/\bu:\d+/g, "u:0"),
    status: response.status,
    setCookie: response.headers.getSetCookie(),
  };
}

beforeEach(() => {
  mocks.signedIn = false;
  mocks.broken = false;
});

it("builds only the landing page ahead of time", () => {
  expect(staticPages.pages).toEqual([{ path: "/" }]);
  expect(staticPages.prerender).toMatchObject({ autoStaticPathsDiscovery: false, crawlLinks: false });
});

it.each(staticPages.pages)("$path is the same page for every visitor", async ({ path }) => {
  const signedOut = await load(path);
  mocks.signedIn = true;
  const signedIn = await load(path);
  expect(signedOut.status).toBe(200);
  expect(signedOut.html).toContain("The work keeps going.");
  expect(signedIn).toEqual(signedOut);
  expect(signedIn.setCookie).toEqual([]);
  expect(signedIn.html).not.toMatch(/ada@example\.com|user-1|session-1|secret-access-token/);
  expect(() => staticPages.prerender.onSuccess({ page: { path }, html: signedOut.html })).not.toThrow();
});

it("stops the build when the landing page fails to render", async () => {
  mocks.broken = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { html } = await load("/");
  expect(() => staticPages.prerender.onSuccess({ page: { path: "/" }, html })).toThrow("/ failed to render");
});
