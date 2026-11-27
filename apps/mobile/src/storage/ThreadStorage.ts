import { Context, Effect, Layer, Option, Schema } from "effect";
import { KeyValueStore } from "effect/persistence";

const draftKey = (threadId: string) => `autopr.mobile.composer-draft:${threadId}`;
const viewedDiffsKey = (threadId: string) => `autopr.mobile.viewed-diffs:${threadId}`;
const initialSubmitKey = (threadId: string) => `autopr.mobile.initial-submit:${threadId}`;

const ViewedDiffs = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeViewedDiffs = Schema.decodeUnknownOption(ViewedDiffs);
const encodeViewedDiffs = Schema.encodeSync(ViewedDiffs);

/** What this device keeps per thread: the composer draft, reviewed diffs, and the initial-prompt handoff. */
export class ThreadStorage extends Context.Service<ThreadStorage, {
  draft(threadId: string): Effect.Effect<Option.Option<string>, KeyValueStore.KeyValueStoreError>;
  /** Saves the composer text; blank text removes the draft. */
  saveDraft(threadId: string, text: string): Effect.Effect<void, KeyValueStore.KeyValueStoreError>;
  /** The diff entries marked viewed; empty when none were saved or the saved value is unreadable. */
  viewedDiffs(threadId: string): Effect.Effect<ReadonlySet<string>, KeyValueStore.KeyValueStoreError>;
  saveViewedDiffs(threadId: string, entryIds: ReadonlySet<string>): Effect.Effect<void, KeyValueStore.KeyValueStoreError>;
  /**
   * Claims the one-time submit of the prompt a thread was created with: true
   * the first time only. A storage failure also answers true, so a new thread
   * is never stranded without the prompt that created it.
   */
  claimInitialSubmit(threadId: string): Effect.Effect<boolean>;
  /** Forgets everything stored for a deleted thread. */
  clear(threadId: string): Effect.Effect<void, KeyValueStore.KeyValueStoreError>;
}>()("@autopr/mobile/storage/ThreadStorage") {
  /** Requires a `KeyValueStore`. */
  static readonly layer = Layer.effect(ThreadStorage, Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore;

    return ThreadStorage.of({
      draft: (threadId) => store.get(draftKey(threadId)).pipe(Effect.map(Option.fromUndefinedOr)),
      saveDraft: (threadId, text) =>
        text.trim() ? store.set(draftKey(threadId), text) : store.remove(draftKey(threadId)),
      viewedDiffs: (threadId) =>
        store.get(viewedDiffsKey(threadId)).pipe(Effect.map((stored) =>
          new Set(stored === undefined ? [] : Option.getOrElse(decodeViewedDiffs(stored), () => [])))),
      saveViewedDiffs: (threadId, entryIds) => store.set(viewedDiffsKey(threadId), encodeViewedDiffs([...entryIds])),
      claimInitialSubmit: Effect.fn("ThreadStorage.claimInitialSubmit")(function* (threadId: string) {
        const key = initialSubmitKey(threadId);
        if ((yield* store.get(key)) === "submitted") return false;
        yield* store.set(key, "submitted");
        return true;
      }, Effect.orElseSucceed(() => true)),
      clear: (threadId) =>
        Effect.forEach(
          [draftKey(threadId), viewedDiffsKey(threadId), initialSubmitKey(threadId)],
          (key) => store.remove(key),
          { concurrency: "unbounded", discard: true },
        ),
    });
  }));
}
