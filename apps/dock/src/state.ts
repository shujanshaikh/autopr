import { Array, Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";

import { isMissing, UserError } from "./errors";
import { Host } from "./host";
import { DockPaths } from "./paths";

export const Pairing = Schema.Struct({
  token: Schema.RedactedFromValue(Schema.String),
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

const StoredState = Schema.fromJsonString(DockState, { space: 2 });

export const withFolders = (state: DockState, added: readonly string[]): DockState =>
  ({ ...state, folders: Array.union(state.folders, added) });

export class DockStore extends Context.Service<DockStore, {
  readonly read: Effect.Effect<DockState, UserError>;
  readonly write: (state: DockState) => Effect.Effect<void, UserError>;
}>()("@autopr/dock/state/DockStore") {
  static readonly layer = Layer.effect(DockStore, Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { processId } = yield* Host;
    const { state: file } = yield* DockPaths;

    const read = Effect.gen(function* () {
      const content = yield* fs.readFileString(file).pipe(
        Effect.asSome,
        Effect.catchIf(isMissing, () => Effect.succeedNone),
        Effect.mapError((error) => new UserError({ message: error.message })),
      );
      if (Option.isNone(content)) return DockState.make({ folders: [] });
      return yield* Schema.decodeEffect(StoredState)(content.value).pipe(
        Effect.mapError(() => new UserError({ message: `${file} is damaged. Fix it, or delete it to pair this machine again.` })),
      );
    }).pipe(Effect.withSpan("DockStore.read"));

    const write = Effect.fn("DockStore.write")(function* (state: DockState) {
      const content = yield* Schema.encodeEffect(StoredState)(state);
      const temporary = `${file}.${processId}.tmp`;
      yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
      yield* fs.writeFileString(temporary, `${content}\n`, { mode: 0o600 });
      yield* fs.rename(temporary, file);
    }, Effect.mapError((error) => new UserError({ message: `Could not save this machine's settings: ${error.message}` })));

    return DockStore.of({ read, write });
  }));
}
