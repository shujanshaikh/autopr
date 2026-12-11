import { Effect, FileSystem, Option, Path, Schema } from "effect";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientResponse } from "effect/http";

import { Host } from "./host";
import { installFolder, type Site, VERSION } from "./site";

const Files = Schema.Record(Schema.String, Schema.String);
const Manifest = Schema.Struct({ files: Files });
const Release = Schema.Struct({ version: Schema.String, files: Files });

const publishedFiles = Effect.fnUntraced(function* (site: Site) {
  const { arch, platform } = yield* Host;
  return yield* HttpClient.get(`${site.origin}/dock/release.json`, { urlParams: { platform: `${platform}-${arch}` } }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Release)),
    Effect.timeout("10 seconds"),
    Effect.option,
    Effect.map(Option.filter((release) => release.version === VERSION)),
    Effect.map(Option.map((release) => release.files)),
  );
});

export const verifyInstall = Effect.fn("verifyInstall")(function* (site: Site) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const folder = yield* installFolder;
  const recorded = yield* fs.readFileString(path.join(folder, "manifest.json")).pipe(
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Manifest))),
    Effect.map((manifest) => manifest.files),
    Effect.orElseSucceed((): typeof Files.Type => ({})),
  );
  const published = yield* publishedFiles(site);
  const expected = Object.entries(Option.getOrElse(published, () => recorded));
  const problems = yield* Effect.forEach(expected, Effect.fnUntraced(function* ([name, sha256]) {
    const bytes = yield* Effect.option(fs.readFile(path.join(folder, name)));
    if (Option.isNone(bytes)) return [`${name} is missing.`];
    return (yield* digest.digestHex(Digest.sha256, bytes.value)) === sha256 ? [] : [`${name} changed after it was installed.`];
  }));
  return {
    checked: expected.length,
    problems: expected.length === 0 ? ["This install has no file list. Run the Autopr installer again."] : problems.flat(),
    published: Option.isSome(published),
  };
});
