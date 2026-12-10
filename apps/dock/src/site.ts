import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Config, Effect, FileSystem, Option, Schema } from "effect";

import { UserError } from "./errors";

declare const __DOCK_VERSION__: string | undefined;

export const VERSION = typeof __DOCK_VERSION__ === "string" ? __DOCK_VERSION__ : "dev";

const Site = Schema.Struct({ origin: Schema.String, convexUrl: Schema.String });
export type Site = typeof Site.Type;

export const INSTALL_DIR = dirname(fileURLToPath(import.meta.url));

export const loadSite = Effect.gen(function* () {
  const origin = yield* Config.option(Config.String("AUTOPR_ORIGIN"));
  const convexUrl = yield* Config.option(Config.String("AUTOPR_CONVEX_URL"));
  if (Option.isSome(origin) && Option.isSome(convexUrl)) return { origin: origin.value, convexUrl: convexUrl.value } satisfies Site;
  const content = yield* FileSystem.FileSystem.use((fs) => fs.readFileString(join(INSTALL_DIR, "site.json")));
  return yield* Schema.decodeEffect(Schema.fromJsonString(Site))(content);
}).pipe(Effect.mapError(() => new UserError({ message: "This install is incomplete. Run the Autopr installer again." })));
