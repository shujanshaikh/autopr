import { createFileRoute } from "@tanstack/react-router";
import type { WorkOS } from "@workos-inc/node";
import { z } from "zod";

import { NO_STORE_HEADERS } from "#/lib/api-route-server";
import { getWorkOSClientId, invalidateBearerAuth, requireWorkOSAuth } from "#/lib/github-oauth-server";
import { getWorkOS } from "#/lib/workos-vault-store";

const redirectUriSchema = z
  .url()
  .refine((value) => {
    const url = new URL(value);
    return url.protocol === "autopr:" || (
      process.env.NODE_ENV === "development" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    );
  }, "Use an AutoPR app redirect URI.");

const requestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("start"),
    redirectUri: redirectUriSchema,
    screenHint: z.enum(["sign-in", "sign-up"]).optional(),
    provider: z.enum(["authkit", "google"]).optional(),
  }),
  z.object({
    action: z.literal("exchange"),
    code: z.string().min(1),
    codeVerifier: z.string().min(32),
  }),
  z.object({
    action: z.literal("refresh"),
    refreshToken: z.string().min(1),
  }),
  z.object({
    action: z.literal("logout"),
  }),
]);

function sessionResponse(session: Awaited<ReturnType<WorkOS["userManagement"]["authenticateWithCode"]>>) {
  return {
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    organizationId: session.organizationId,
    user: {
      id: session.user.id,
      email: session.user.email,
      firstName: session.user.firstName,
      lastName: session.user.lastName,
      profilePictureUrl: session.user.profilePictureUrl,
    },
  };
}

async function POST({ request }: { request: Request }) {
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Invalid mobile authentication request." }, { status: 400 });
  }

  let workos: WorkOS;
  let clientId: string;
  try {
    workos = getWorkOS();
    clientId = getWorkOSClientId();
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Authentication is not configured." }, { status: 500 });
  }

  try {
    if (parsed.data.action === "start") {
      const authorization = await workos.userManagement.getAuthorizationUrlWithPKCE({
        clientId,
        provider: parsed.data.provider === "google" ? "GoogleOAuth" : "authkit",
        redirectUri: parsed.data.redirectUri,
        ...(parsed.data.provider === "google"
          ? {}
          : { screenHint: parsed.data.screenHint }),
      });
      return Response.json(authorization, { headers: NO_STORE_HEADERS });
    }

    if (parsed.data.action === "exchange") {
      const session = await workos.userManagement.authenticateWithCode({
        clientId,
        code: parsed.data.code,
        codeVerifier: parsed.data.codeVerifier,
      });
      return Response.json(sessionResponse(session), { headers: NO_STORE_HEADERS });
    }

    if (parsed.data.action === "logout") {
      const auth = await requireWorkOSAuth();
      if (auth.sessionId) {
        await workos.userManagement.revokeSession({ sessionId: auth.sessionId });
      }
      invalidateBearerAuth(auth.accessToken);
      return Response.json({ success: true }, { headers: NO_STORE_HEADERS });
    }

    const session = await workos.userManagement.authenticateWithRefreshToken({
      clientId,
      refreshToken: parsed.data.refreshToken,
    });
    return Response.json(sessionResponse(session), { headers: NO_STORE_HEADERS });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Authentication failed.";
    return Response.json({ error: message }, { status: 401 });
  }
}

export const Route = createFileRoute("/api/mobile/auth")({
  server: {
    handlers: { POST },
  },
});
