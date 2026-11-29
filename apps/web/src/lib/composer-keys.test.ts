import { describe, expect, it } from "vite-plus/test";

import { composerEnterAction, midRunPlaceholder, type ComposerKeyBehaviors } from "./composer-keys";

const defaults: ComposerKeyBehaviors = { enterBehavior: "queue", modEnterBehavior: "interrupt", altEnterBehavior: "queue" };

function key(overrides: Partial<KeyboardEvent> = {}) {
  return { key: "Enter", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...overrides };
}

describe("composerEnterAction", () => {
  it("maps each Enter combo to its configured mid-run behavior", () => {
    const behaviors: ComposerKeyBehaviors = { enterBehavior: "newline", modEnterBehavior: "queue", altEnterBehavior: "interrupt" };
    expect(composerEnterAction(key(), behaviors, true)).toBe("newline");
    expect(composerEnterAction(key({ metaKey: true }), behaviors, true)).toBe("queue");
    expect(composerEnterAction(key({ ctrlKey: true }), behaviors, true)).toBe("queue");
    expect(composerEnterAction(key({ altKey: true }), behaviors, true)).toBe("interrupt");
  });

  it("keeps the idle shortcuts when no run is active", () => {
    const behaviors: ComposerKeyBehaviors = { enterBehavior: "newline", modEnterBehavior: "queue", altEnterBehavior: "interrupt" };
    expect(composerEnterAction(key(), behaviors, false)).toBe("queue");
    expect(composerEnterAction(key({ altKey: true }), behaviors, false)).toBe("queue");
    expect(composerEnterAction(key({ metaKey: true }), behaviors, false)).toBe("interrupt");
  });

  it("queues Ctrl/Cmd+Alt+Enter instead of using the Ctrl/Cmd+Enter behavior", () => {
    expect(composerEnterAction(key({ ctrlKey: true, altKey: true }), defaults, true)).toBe("queue");
    expect(composerEnterAction(key({ metaKey: true, altKey: true }), defaults, true)).toBe("queue");
  });

  it("ignores Shift+Enter, IME composition, and other keys", () => {
    expect(composerEnterAction(key({ shiftKey: true }), defaults, true)).toBeUndefined();
    expect(composerEnterAction(key({ isComposing: true }), defaults, true)).toBeUndefined();
    expect(composerEnterAction(key({ key: "a" }), defaults, true)).toBeUndefined();
  });
});

describe("midRunPlaceholder", () => {
  it("keeps the current hint for the default behaviors", () => {
    expect(midRunPlaceholder(defaults)).toBe("Queue a follow-up · Ctrl/⌘+Enter to interrupt");
  });

  it("lists each send shortcut once when Enter adds a newline", () => {
    expect(midRunPlaceholder({ ...defaults, enterBehavior: "newline" }))
      .toBe("Write a follow-up · Ctrl/⌘+Enter to interrupt · Alt/⌥+Enter to queue");
    expect(midRunPlaceholder({ enterBehavior: "newline", modEnterBehavior: "queue", altEnterBehavior: "queue" }))
      .toBe("Write a follow-up · Ctrl/⌘+Enter to queue");
  });
});
