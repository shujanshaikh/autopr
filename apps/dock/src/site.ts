import { Config, Effect, FileSystem, Option, Path, Schema } from "effect";

import { UserError } from "./errors";

declare const __DOCK_VERSION__: string | undefined;

export const VERSION = typeof __DOCK_VERSION__ === "string" ? __DOCK_VERSION__ : "dev";

const Site = Schema.Struct({ origin: Schema.String, convexUrl: Schema.String });
export type Site = typeof Site.Type;

export const installFolder = Path.Path.use((path) => Effect.orDie(path.fromFileUrl(new URL(".", import.meta.url))));

export const loadSite = Effect.gen(function* () {
  const chosen = yield* Config.option(Config.all({
    origin: Config.String("AUTOPR_ORIGIN"),
    convexUrl: Config.String("AUTOPR_CONVEX_URL"),
  }));
  if (Option.isSome(chosen)) return chosen.value;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const content = yield* fs.readFileString(path.join(yield* installFolder, "site.json"));
  return yield* Schema.decodeEffect(Schema.fromJsonString(Site))(content);
}).pipe(Effect.mapError(() => new UserError({ message: "This install is incomplete. Run the Autopr installer again." })));
