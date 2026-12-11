import { Console, Effect, FileSystem, Layer, Ref } from "effect";

import { DockControl } from "./control";
import { requireUser } from "./doctor";
import { UserError } from "./errors";
import { Git } from "./git";
import { Host } from "./host";
import { pair } from "./pairing";
import { DockPaths } from "./paths";
import { Processes } from "./processes";
import { Relay } from "./relay";
import { runSession, thisMachine } from "./session";
import { loadSite, type Site, VERSION } from "./site";
import { type DockState, DockStore, withFolders } from "./state";

const serve = Effect.fnUntraced(function* (site: Site, dirs: readonly string[], online: Ref.Ref<Effect.Effect<boolean>>) {
  const relay = yield* Relay;
  const store = yield* DockStore;
  const state = yield* Ref.make(withFolders(yield* store.read, dirs));
  const save = (update: (current: DockState) => DockState) => Effect.flatMap(Ref.updateAndGet(state, update), store.write);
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
    }).pipe(Effect.ensuring(Ref.set(online, Effect.succeed(false))));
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
  const fs = yield* FileSystem.FileSystem;
  const control = yield* DockControl;
  const { processId, terminalClosed } = yield* Host;
  const { worktrees } = yield* DockPaths;
  yield* fs.makeDirectory(worktrees, { recursive: true, mode: 0o700 });
  const online = yield* Ref.make<Effect.Effect<boolean>>(Effect.succeed(false));
  yield* control.hold(Effect.map(Effect.flatten(Ref.get(online)), (connected) => ({ pid: processId, version: VERSION, online: connected })));
  yield* serve(site, dirs, online).pipe(
    Effect.raceFirst(Effect.andThen(terminalClosed, new UserError({ message: "The terminal closed, so the dock stopped." }))),
    Effect.provide(Layer.merge(Git.layer.pipe(Layer.provideMerge(Processes.layer)), Relay.layer(site.convexUrl))),
    Effect.onInterrupt(() => Console.log("\nThe dock stopped. Threads on this machine wait until it runs again.")),
  );
}, Effect.scoped, Effect.catchTags({
  PlatformError: (error) => new UserError({ message: error.message }),
  RelayError: (error) => new UserError({ message: `Lost the connection to Autopr: ${error.message}` }),
}));
