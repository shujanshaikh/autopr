import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { flatErrorResponse, toApiError } from "#/lib/api-route-server";
import { pollAuthenticatedGrokDeviceAuthorization } from "#/lib/grok-auth-server";

const requestSchema = z.object({ flowId: z.string().min(1) });

async function POST({ request }: { request: Request }) {
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Missing Grok authorization flow." }, { status: 400 });
  try {
    return Response.json(await pollAuthenticatedGrokDeviceAuthorization(parsed.data.flowId));
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 500,
      code: "GROK_AUTHORIZATION_FAILED",
      message: "Could not check Grok authorization.",
    }));
  }
}

export const Route = createFileRoute("/api/grok/device/poll")({
  server: { handlers: { POST } },
});
