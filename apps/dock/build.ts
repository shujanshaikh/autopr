import * as NodeCrypto from "@effect/platform-node-shared/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import { Digest } from "effect/crypto";
import { build } from "vite-plus";

const VERSION_MARK = "autopr-dock-version";

export class DockBuildError extends Schema.TaggedError<DockBuildError>()("DockBuildError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface DockRelease {
  readonly version: string;
  readonly script: string;
  readonly installSh: string;
  readonly installPs1: string;
  readonly files: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

const Package = Schema.Struct({ version: Schema.String });
const NodeRuntime = Schema.Struct({
  version: Schema.String,
  platforms: Schema.Record(Schema.String, Schema.Struct({ download: Schema.String, node: Schema.String })),
});

const sha256 = Effect.fnUntraced(function* (data: string) {
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(data));
});
const isWindows = (platform: string) => platform.startsWith("win32");

const bundle = Effect.fn("bundleDock")(function* (root: string) {
  const output = yield* Effect.tryPromise({
    try: () => build({
      root,
      configFile: false,
      envDir: false,
      publicDir: false,
      logLevel: "warn",
      mode: "production",
      define: { __DOCK_VERSION__: JSON.stringify(VERSION_MARK) },
      ssr: { noExternal: true, target: "node" },
      build: {
        ssr: "src/main.ts",
        target: "node24",
        minify: true,
        write: false,
        rolldownOptions: { output: { format: "esm", codeSplitting: false } },
      },
    }),
    catch: (cause) => new DockBuildError({ message: "Could not bundle the dock.", cause }),
  });
  const [result] = [output].flat();
  if (!result || !("output" in result)) return yield* new DockBuildError({ message: "The dock bundle is empty." });
  return result.output[0].code;
});

export const buildDock = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL(".", import.meta.url));
  const read = (...file: string[]) => fs.readFileString(path.join(root, ...file));
  const { version } = yield* Effect.flatMap(read("package.json"), Schema.decodeEffect(Schema.fromJsonString(Package)));
  const node = yield* Effect.flatMap(read("node-runtime.json"), Schema.decodeEffect(Schema.fromJsonString(NodeRuntime)));
  const platforms = Object.entries(node.platforms);

  const code = yield* bundle(root);
  const release = `${version}-${(yield* sha256(code + node.version)).slice(0, 10)}`;
  const script = code.replaceAll(VERSION_MARK, release);
  const scriptSha = yield* sha256(script);
  const marks: Record<string, string> = {
    VERSION: release,
    SCRIPT_SHA: scriptSha,
    NODE_VERSION: node.version,
    NODE_CASES: platforms
      .filter(([platform]) => !isWindows(platform))
      .map(([platform, { download, node }]) => `    ${platform}) archive_sha=${download} node_sha=${node} ;;`)
      .join("\n"),
    NODE_SHAS: platforms
      .filter(([platform]) => isWindows(platform))
      .map(([platform, { node }]) => `${platform.slice("win32-".length)} = '${node}'`)
      .join("; "),
  };
  const installer = (file: string) => Effect.map(read("install", file), (template) =>
    Object.entries(marks).reduce((text, [mark, value]) => text.replaceAll(`@${mark}@`, value), template));

  return {
    version: release,
    script,
    installSh: yield* installer("install.sh"),
    installPs1: yield* installer("install.ps1"),
    files: Object.fromEntries(platforms.map(([platform, { node }]) => [platform, {
      [isWindows(platform) ? "node.exe" : "node"]: node,
      "autopr-dock.mjs": scriptSha,
    }])),
  } satisfies DockRelease;
}).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, NodeCrypto.layerDigest)));
