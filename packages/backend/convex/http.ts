import { httpRouter } from "convex/server";

import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { r2, SIGNED_URL_TTL_SECONDS } from "./lib/r2";
import { parseScreenshotPath, SCREENSHOT_ROUTE_PREFIX } from "./lib/screenshotArtifacts";

const http = httpRouter();

http.route({
  pathPrefix: SCREENSHOT_ROUTE_PREFIX,
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const screenshot = parseScreenshotPath(new URL(request.url).pathname);
    const r2Key = screenshot && await ctx.runQuery(internal.recordingArtifacts.getScreenshotKeyInternal, screenshot);
    if (!r2Key) return new Response("Not found", { status: 404 });
    const location = await r2.getUrl(r2Key, { expiresIn: SIGNED_URL_TTL_SECONDS });
    return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
  }),
});

export default http;
