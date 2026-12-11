import "@tanstack/react-start/server-only";

import { Effect, Option } from "effect";
import { HttpServerRequest } from "effect/http";

import { ApiError, searchParams } from "#/lib/api-route-server";
import { optionalEnv } from "#/lib/workos-client";

const ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/;
const CONVEX_URL = /^https?:\/\/[A-Za-z0-9.:/-]+$/;

const textResponse = (body: string, contentType: string) =>
  new Response(body, { headers: { "Content-Type": `${contentType}; charset=utf-8`, "Cache-Control": "no-cache" } });

const installerFor = Effect.fnUntraced(function* (template: string) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const origin = new URL((yield* HttpServerRequest.toWeb(request)).url).origin;
  const convexUrl = Option.getOrElse(yield* optionalEnv("VITE_CONVEX_URL"), () => "");
  if (!ORIGIN.test(origin) || !CONVEX_URL.test(convexUrl)) {
    return yield* new ApiError({ status: 500, code: "DOCK_INSTALLER_UNAVAILABLE", message: "The installer is not available on this address." });
  }
  return textResponse(template.replaceAll("@ORIGIN@", origin).replaceAll("@CONVEX_URL@", convexUrl), "text/plain");
});

export const dockDownload = Effect.fn("dockDownload")(function* (file: string) {
  const { default: release } = yield* Effect.promise(() => import("virtual:dock-release"));
  switch (file) {
    case "install.sh":
      return yield* installerFor(release.installSh);
    case "install.ps1":
      return yield* installerFor(release.installPs1);
    case "autopr-dock":
      return textResponse(release.script, "text/javascript");
    case "release.json": {
      const { platform = "" } = yield* searchParams("platform");
      const files = release.files[platform];
      if (files && Object.hasOwn(release.files, platform)) return Response.json({ version: release.version, files }, { headers: { "Cache-Control": "no-cache" } });
    }
  }
  return yield* new ApiError({ status: 404, code: "NOT_FOUND", message: "There is no such download." });
});
