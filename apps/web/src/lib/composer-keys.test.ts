import { describe, expect, it } from "vite-plus/test";

import { composerEnterAction, type ComposerKeyBehaviors } from "./composer-keys";

const defaults: ComposerKeyBehaviors = { enterBehavior: "queue", modEnterBehavior: "interrupt", altEnterBehavior: "queue" };

function key(overrides: Partial<KeyboardEvent> = {}) {
  return { key: "Enter", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...overrides };
}

describe("composerEnterAction", () => {
  it("ignores Shift+Enter, IME composition, and other keys", () => {
    expect(composerEnterAction(key({ shiftKey: true }), defaults, true)).toBeUndefined();
    expect(composerEnterAction(key({ isComposing: true }), defaults, true)).toBeUndefined();
    expect(composerEnterAction(key({ key: "a" }), defaults, true)).toBeUndefined();
  });
});
