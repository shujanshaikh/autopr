import * as NodeRuntime from "@effect/platform-node-shared/NodeRuntime";
import { Console, Effect, Layer, Logger, Option, Path, References } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { DockControl } from "./control";
import { runDock } from "./dock";
import { runDoctor } from "./doctor";
import { UserError } from "./errors";
import { PlatformLayer } from "./platform";
import { loadSite, VERSION } from "./site";
import { type DockState, DockStore, withFolders } from "./state";
import { verifyInstall } from "./verify";

const status = Command.make("status", {}, Effect.fnUntraced(function* () {
  const control = yield* DockControl;
  const store = yield* DockStore;
  const running = yield* control.running;
  const { pairing } = yield* store.read;
  yield* Console.log([
    Option.match(running, {
      onNone: () => "Dock     not running",
      onSome: ({ online, pid, version }) => `Dock     ${online ? "running, online" : "running, not connected"} (process ${pid}, version ${version})`,
    }),
    `Device   ${pairing?.name ?? "not paired"}`,
    ...(pairing ? [`Account  ${pairing.accountLabel}`] : []),
  ].join("\n"));
})).pipe(Command.withDescription("Show whether the dock runs and who it is paired with"));

const MARKS = { ok: "✓", warning: "!", failed: "✗" };

const doctor = Command.make("doctor", {}, Effect.fnUntraced(function* () {
  const store = yield* DockStore;
  const checks = yield* runDoctor(yield* loadSite, yield* store.read);
  yield* Console.log(checks.map(({ name, status: result, detail }) => `${MARKS[result]} ${name.padEnd(9)} ${detail}`).join("\n"));
  const failed = checks.filter((check) => check.status === "failed").length;
  if (failed > 0) return yield* new UserError({ message: `${failed} ${failed === 1 ? "check" : "checks"} failed.` });
})).pipe(Command.withDescription("Check this machine, the install, the pairing and the tools"));

const verify = Command.make("verify", {}, Effect.fnUntraced(function* () {
  const { checked, problems, published } = yield* verifyInstall(yield* loadSite);
  if (problems.length > 0) return yield* new UserError({ message: problems.join("\n") });
  yield* Console.log(`✓ ${checked} installed files match ${published ? "the files Autopr publishes for this version" : "the list saved when they were installed"}.`);
})).pipe(Command.withDescription("Check the installed files"));

const changeFolders = Effect.fnUntraced(function* (change: (state: DockState) => Effect.Effect<DockState, UserError>) {
  const control = yield* DockControl;
  const store = yield* DockStore;
  if (Option.isSome(yield* control.running)) {
    return yield* new UserError({ message: "Stop the dock before you change its folders, or start it with --dir <path>." });
  }
  yield* store.write(yield* change(yield* store.read));
});

const addFolder = Command.make("add", { folder: Argument.Directory("path", { mustExist: true }) }, Effect.fnUntraced(function* ({ folder }) {
  yield* changeFolders((state) => Effect.succeed(withFolders(state, [folder])));
  yield* Console.log(`Linked ${folder}`);
})).pipe(Command.withDescription("Link a folder that holds your clones"));

const removeFolder = Command.make("remove", { folder: Argument.String("path") }, Effect.fnUntraced(function* (input) {
  const folder = (yield* Path.Path).resolve(input.folder);
  yield* changeFolders((state) => state.folders.includes(folder)
    ? Effect.succeed({ ...state, folders: state.folders.filter((linked) => linked !== folder) })
    : Effect.fail(new UserError({ message: `${folder} is not linked.` })));
  yield* Console.log(`Unlinked ${folder}`);
})).pipe(Command.withDescription("Unlink a folder"));

const dirs = Command.make("dirs", {}, Effect.fnUntraced(function* () {
  const store = yield* DockStore;
  const { folders } = yield* store.read;
  yield* Console.log(folders.length > 0 ? folders.join("\n") : "No linked folders. Add one with: autopr dock dirs add <path>");
})).pipe(
  Command.withDescription("List linked folders"),
  Command.withSubcommands([addFolder, removeFolder]),
);

const version = Command.make("version", {}, () => Console.log(VERSION)).pipe(Command.withDescription("Print the version"));

const dock = Command.make("dock", {
  dir: Flag.Directory("dir", { mustExist: true }).pipe(
    Flag.withDescription("Link a folder that holds your clones; repeat it for more"),
    Flag.atLeast(0),
  ),
  verbose: Flag.Boolean("verbose").pipe(Flag.withDescription("Print logs"), Flag.withDefault(false)),
}, ({ dir, verbose }) => runDock(dir).pipe(
  Effect.provideService(References.MinimumLogLevel, verbose ? "Debug" : "Warn"),
)).pipe(
  Command.withDescription("Run Autopr threads on this machine"),
  Command.withSubcommands([status, doctor, dirs, verify, version]),
);

const autopr = Command.make("autopr").pipe(Command.withSubcommands([dock]));

const StderrLogs = Logger.layer([Logger.withConsoleError(Logger.formatSimple)]);

autopr.pipe(
  Command.run({ version: VERSION }),
  Effect.provide(Layer.merge(PlatformLayer, StderrLogs)),
  NodeRuntime.runMain,
);
