import { Context, Effect, Layer, Option, Schema } from "effect";
import { KeyValueStore } from "effect/persistence";

import { ThemePreference } from "../theme";

const THEME_KEY = "autopr.mobile.theme-preference";
const DIFF_WRAP_KEY = "autopr.mobile.diff-wrap";

const decodeThemePreference = Schema.decodeUnknownOption(ThemePreference);

export class Preferences extends Context.Service<Preferences, {
  readonly themePreference: Effect.Effect<Option.Option<ThemePreference>, KeyValueStore.KeyValueStoreError>;
  setThemePreference(preference: ThemePreference): Effect.Effect<void, KeyValueStore.KeyValueStoreError>;
  readonly diffWrap: Effect.Effect<boolean, KeyValueStore.KeyValueStoreError>;
  setDiffWrap(wrap: boolean): Effect.Effect<void, KeyValueStore.KeyValueStoreError>;
}>()("@autopr/mobile/storage/Preferences") {
  static readonly layer = Layer.effect(Preferences, Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore;
    return Preferences.of({
      themePreference: store.get(THEME_KEY).pipe(Effect.map(decodeThemePreference)),
      setThemePreference: (preference) => store.set(THEME_KEY, preference),
      diffWrap: store.get(DIFF_WRAP_KEY).pipe(Effect.map((stored) => stored === "1")),
      setDiffWrap: (wrap) => store.set(DIFF_WRAP_KEY, wrap ? "1" : "0"),
    });
  }));
}
