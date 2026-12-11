import { Console, Effect, FileSystem, Layer, Ref } from "effect";

import { holdDock } from "./control";
import { requireUser } from "./doctor";
import { UserError } from "./errors";
import { Git } from "./git";
import { pair } from "./pairing";
import { DockPaths } from "./paths";
import { Processes } from "./processes";
import { Relay } from "./relay";
import { runSession, thisMachine } from "./session";
import { loadSite, type Site, VERSION } from "./site";
import { type DockState, readState, withFolders, writeState } from "./state";

const DeviceLayer = Git.layer.pipe(Layer.provideMerge(Processes.layer));

const closedTerminal = Effect.callback<never, UserError>((resume) => {
  const closed = () => resume(Effect.fail(new UserError({ message: "The terminal closed, so the dock stopped." })));
  process.once("SIGHUP", closed);
  return Effect.sync(() => process.removeListener("SIGHUP", closed));
});

const serve = Effect.fnUntraced(function* (site: Site, dirs: readonly string[], online: Ref.Ref<() => boolean>) {
  const relay = yield* Relay;
  const state = yield* Ref.make(withFolders(yield* readState, dirs));
  const save = (update: (current: DockState) => DockState) => Effect.flatMap(Ref.updateAndGet(state, update), writeState);
  yield* save((current) => current);
  for (;;) {
    const { pairing: saved, folders } = yield* Ref.get(state);
    const pairing = saved?.convexUrl === site.convexUrl ? saved : yield* pair(site);
    yield* save((current) => ({ ...current, pairing }));
    const ended = yield* runSession({
      token: pairing.token,
      folders,
      onReady: Effect.fnUntraced(function* ({ name, accountLabel }) {
        yield* Ref.set(online, relay.connected);
        yield* save((current) => ({ ...current, pairing: { ...pairing, name, accountLabel } }));
        yield* Console.log(`${name} is online for ${accountLabel}. Pick it in Machine when you start a thread.`);
        if (folders.length === 0) yield* Console.log("No folders are linked, so repositories are cloned when a thread needs them. Link your clones with --dir <path>.");
        yield* Console.log("Press Ctrl-C to stop.");
      }),
    }).pipe(Effect.ensuring(Ref.set(online, () => false)));
    if (ended === "outdated") return yield* new UserError({ message: `This dock is too old for Autopr. Update it with the installer at ${site.origin}/settings/devices.` });
    if (ended === "replaced") return yield* new UserError({ message: "Another dock started with this machine's pairing, so this one stopped." });
    yield* Console.log("This machine is no longer paired.");
    yield* save((current) => ({ folders: current.folders }));
  }
});

export const runDock = Effect.fn("runDock")(function* (dirs: readonly string[]) {
  yield* requireUser;
  yield* thisMachine;
  const site = yield* loadSite;
  const { worktrees } = yield* DockPaths;
  yield* FileSystem.FileSystem.use((fs) => fs.makeDirectory(worktrees, { recursive: true, mode: 0o700 }));
  const online = yield* Ref.make((): boolean => false);
  yield* holdDock(() => ({ pid: process.pid, version: VERSION, online: Ref.getUnsafe(online)() }));
  yield* serve(site, dirs, online).pipe(
    Effect.raceFirst(closedTerminal),
    Effect.provide(Layer.merge(DeviceLayer, Relay.layer(site.convexUrl))),
    Effect.onInterrupt(() => Console.log("\nThe dock stopped. Threads on this machine wait until it runs again.")),
  );
}, Effect.scoped, Effect.catchTags({
  PlatformError: (error) => Effect.fail(new UserError({ message: error.message })),
  RelayError: (error) => Effect.fail(new UserError({ message: `Lost the connection to Autopr: ${error.message}` })),
}));
