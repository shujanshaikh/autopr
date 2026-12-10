import { createHash } from "node:crypto";

import { Effect, FileSystem, Path, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { INSTALL_DIR, type Site, VERSION } from "./site";

const Files = Schema.Record(Schema.String, Schema.String);
const Manifest = Schema.Struct({ files: Files });
const Release = Schema.Struct({ version: Schema.String, files: Files });

const publishedFiles = Effect.fnUntraced(function* (site: Site) {
  const release = yield* HttpClient.get(`${site.origin}/dock/release.json`, {
    urlParams: { platform: `${process.platform}-${process.arch}` },
  }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Release)),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
  return release?.version === VERSION ? release.files : undefined;
});

export interface Verification {
  readonly checked: number;
  readonly problems: readonly string[];
  readonly source: "published" | "installed";
}

export const verifyInstall = Effect.fn("verifyInstall")(function* (site: Site): Effect.fn.Return<Verification, never, FileSystem.FileSystem | Path.Path | HttpClient.HttpClient> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recorded = yield* fs.readFileString(path.join(INSTALL_DIR, "manifest.json")).pipe(
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Manifest))),
    Effect.map((manifest) => manifest.files),
    Effect.orElseSucceed((): typeof Files.Type => ({})),
  );
  const published = yield* publishedFiles(site);
  const expected = Object.entries(published ?? recorded);
  const problems = yield* Effect.forEach(expected, Effect.fnUntraced(function* ([name, sha256]) {
    const bytes = yield* Effect.orElseSucceed(fs.readFile(path.join(INSTALL_DIR, name)), () => undefined);
    if (!bytes) return [`${name} is missing.`];
    return createHash("sha256").update(bytes).digest("hex") === sha256 ? [] : [`${name} changed after it was installed.`];
  }));
  return {
    checked: expected.length,
    problems: expected.length === 0 ? ["This install has no file list. Run the Autopr installer again."] : problems.flat(),
    source: published ? "published" : "installed",
  };
});
