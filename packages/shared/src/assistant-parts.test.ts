import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { mergePersistedAssistantParts } from "./assistant-parts";

const parts = (...values: object[]) => values as UIMessage["parts"];

const runTool = (extra: object) => ({
  type: "dynamic-tool",
  toolName: "run",
  toolCallId: "tool-1",
  input: { command: "pnpm test" },
  ...extra,
});

describe("mergePersistedAssistantParts", () => {
  it("keeps live output while the persisted assistant is still empty", () => {
    const live = parts({ type: "text", text: "Still working", state: "streaming" });
    expect(mergePersistedAssistantParts(live, [])).toBe(live);
  });

  it("uses longer persisted text over stale live text", () => {
    const live = parts({ type: "text", text: "I'll inspect the repository status." });
    const persisted = parts({
      type: "text",
      text: "I'll inspect the repository status.\n\nLatest changes on main: fixed the UI.",
    });
    expect(mergePersistedAssistantParts(live, persisted, { allowPersistedRemoval: true })).toBe(persisted);
  });

  it("keeps newer streaming text over shorter persisted text", () => {
    const live = parts({
      type: "text",
      state: "streaming",
      text: "I'll inspect the repository status and keep streaming details.",
    });
    const persisted = parts({ type: "text", text: "I'll inspect the repository status." });
    expect(mergePersistedAssistantParts(live, persisted, { allowPersistedRemoval: true })).toBe(live);
  });

  it("uses longer persisted text even when the live text is still marked streaming", () => {
    const live = parts({ type: "text", state: "streaming", text: "I'll inspect the repository status." });
    const persisted = parts({
      type: "text",
      text: "I'll inspect the repository status.\n\nLatest changes on main: fixed the UI.",
    });
    expect(mergePersistedAssistantParts(live, persisted, { allowPersistedRemoval: true })).toBe(persisted);
  });

  it("adopts a completed persisted text part", () => {
    const persisted = parts({ type: "text", text: "Finished response", state: "done" });
    expect(mergePersistedAssistantParts(
      parts({ type: "text", text: "Finished", state: "streaming" }),
      persisted,
    )).toBe(persisted);
  });

  it("adopts a finished persisted tool by tool-call id", () => {
    const persisted = parts(runTool({ state: "output-available", output: "done" }));
    expect(mergePersistedAssistantParts(parts(runTool({ state: "input-available" })), persisted)).toBe(persisted);
  });

  it("replaces a preliminary streamed result with the persisted final one", () => {
    const live = parts(runTool({ state: "output-available", preliminary: true, output: { text: "partial" } }));
    const persisted = parts(runTool({ state: "output-available", output: "OK exit=0 1.0s\noutput:\nall passed" }));
    expect(mergePersistedAssistantParts(live, persisted)).toBe(persisted);
  });

  it("drops a tool that was still streaming output once the run settles", () => {
    const persisted = parts({ type: "text", text: "Stopped", state: "done" });
    const live = parts(
      ...persisted,
      runTool({ state: "output-available", preliminary: true, output: { text: "partial" } }),
    );
    expect(mergePersistedAssistantParts(live, persisted, { allowPersistedRemoval: true })).toBe(persisted);
  });

  it("drops dangling streamed tools after a run settles", () => {
    const persisted = parts({ type: "text", text: "Stopped", state: "done" });
    const live = parts(...persisted, runTool({ state: "input-available" }));
    expect(mergePersistedAssistantParts(live, persisted, { allowPersistedRemoval: true })).toBe(persisted);
  });
});
