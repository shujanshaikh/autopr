import { httpRouter } from "convex/server";
import { Effect } from "effect";

import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { runQuery } from "./lib/action";
import { SIGNED_URL_TTL_SECONDS, signedR2Url } from "./lib/r2";
import { runDefaultAction } from "./lib/runtime";
import { parseScreenshotPath, SCREENSHOT_ROUTE_PREFIX } from "./lib/screenshotArtifacts";

const http = httpRouter();

http.route({
  pathPrefix: SCREENSHOT_ROUTE_PREFIX,
  method: "GET",
  handler: httpAction((ctx, request) => runDefaultAction(ctx, Effect.gen(function* () {
    const screenshot = parseScreenshotPath(new URL(request.url).pathname);
    const r2Key = screenshot && (yield* runQuery(internal.recordingArtifacts.getScreenshotKeyInternal, screenshot));
    if (!r2Key) return new Response("Not found", { status: 404 });
    const location = yield* signedR2Url(r2Key, SIGNED_URL_TTL_SECONDS);
    return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
  }))),
});

export default http;
