import { Effect, FileSystem, Path, Schema } from "effect";

import { isMissing, UserError } from "./errors";
import { DockPaths } from "./paths";

export const Pairing = Schema.Struct({
  token: Schema.String,
  name: Schema.String,
  accountLabel: Schema.String,
  convexUrl: Schema.String,
});
export type Pairing = typeof Pairing.Type;

export const DockState = Schema.Struct({
  pairing: Schema.optional(Pairing),
  folders: Schema.Array(Schema.String),
});
export type DockState = typeof DockState.Type;

const StoredState = Schema.fromJsonString(DockState);

export const readState = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { state } = yield* DockPaths;
  const content = yield* fs.readFileString(state).pipe(Effect.catchIf(isMissing, () => Effect.succeed(undefined)));
  if (content === undefined) return { folders: [] } satisfies DockState as DockState;
  return yield* Schema.decodeEffect(StoredState)(content).pipe(
    Effect.mapError(() => new UserError({ message: `${state} is damaged. Fix it, or delete it to pair this machine again.` })),
  );
}).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(new UserError({ message: error.message }))));

export const writeState = Effect.fn("writeState")(function* (value: DockState) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { state } = yield* DockPaths;
  const temporary = `${state}.${process.pid}.tmp`;
  yield* fs.makeDirectory(path.dirname(state), { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  yield* fs.rename(temporary, state);
}, Effect.mapError((error) => new UserError({ message: `Could not save this machine's settings: ${error.message}` })));

export const withFolders = (state: DockState, added: readonly string[]): DockState =>
  ({ ...state, folders: [...new Set([...state.folders, ...added])] });

export const withoutFolder = (state: DockState, removed: string): DockState =>
  ({ ...state, folders: state.folders.filter((folder) => folder !== removed) });
