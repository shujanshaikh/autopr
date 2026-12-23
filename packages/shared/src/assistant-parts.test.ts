import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { mergePersistedAssistantParts, sanitizeStoppedAssistantParts, stripClientProviderMetadata } from "./assistant-parts";

const parts = (...values: object[]) => values as UIMessage["parts"];

const runTool = (extra: object) => ({
  type: "dynamic-tool",
  toolName: "bash",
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

  it("adopts a finished persisted tool by tool-call id", () => {
    const persisted = parts(runTool({ state: "output-available", output: "done" }));
    expect(mergePersistedAssistantParts(parts(runTool({ state: "input-available" })), persisted)).toBe(persisted);
  });

  it("replaces a preliminary streamed result with the persisted final one", () => {
    const live = parts(runTool({ state: "output-available", preliminary: true, output: { ok: true, text: "partial" } }));
    const persisted = parts(runTool({ state: "output-available", output: { ok: true, text: "all passed" } }));
    expect(mergePersistedAssistantParts(live, persisted)).toBe(persisted);
  });

  it("drops a tool that was still streaming output once the run settles", () => {
    const persisted = parts({ type: "text", text: "Stopped", state: "done" });
    const live = parts(
      ...persisted,
      runTool({ state: "output-available", preliminary: true, output: { ok: true, text: "partial" } }),
    );
    expect(mergePersistedAssistantParts(live, persisted, { allowPersistedRemoval: true })).toBe(persisted);
  });
});

describe("stripClientProviderMetadata", () => {
  it("strips non-UI providerMetadata and callProviderMetadata while preserving file autopr metadata", () => {
    const cleanFile = {
      type: "file",
      mediaType: "image/png",
      filename: "shot.png",
      url: "https://r2.test/shot.png",
      providerMetadata: { autopr: { r2Key: "uploads/shot.png", size: 512 } },
    } as UIMessage["parts"][number];
    expect(stripClientProviderMetadata(cleanFile)).toBe(cleanFile);

    const mixedFile = {
      type: "file",
      mediaType: "image/png",
      filename: "shot.png",
      url: "https://r2.test/shot.png",
      providerMetadata: { autopr: { r2Key: "uploads/shot.png" }, openai: { fileId: "f1" } },
    } as UIMessage["parts"][number];
    expect(stripClientProviderMetadata(mixedFile)).toEqual({
      type: "file",
      mediaType: "image/png",
      filename: "shot.png",
      url: "https://r2.test/shot.png",
      providerMetadata: { autopr: { r2Key: "uploads/shot.png" } },
    });

    const providerOnlyFile = {
      type: "file",
      mediaType: "image/png",
      url: "https://r2.test/shot.png",
      providerMetadata: { openai: { fileId: "f1" } },
    } as UIMessage["parts"][number];
    expect(stripClientProviderMetadata(providerOnlyFile)).toEqual({
      type: "file",
      mediaType: "image/png",
      url: "https://r2.test/shot.png",
    });

    expect(stripClientProviderMetadata({
      type: "reasoning",
      text: "Thinking",
      state: "done",
      providerMetadata: { anthropic: { signature: "sig" }, openai: { reasoningEncryptedContent: "enc" } },
    })).toEqual({ type: "reasoning", text: "Thinking", state: "done" });

    expect(stripClientProviderMetadata({
      type: "text",
      text: "Done.",
      state: "done",
      providerMetadata: { openai: { itemId: "msg_1", phase: "final_answer" } },
    })).toEqual({ type: "text", text: "Done.", state: "done" });

    expect(stripClientProviderMetadata({
      type: "tool-apply_patch",
      toolCallId: "c1",
      state: "output-available",
      input: { callId: "c1" },
      callProviderMetadata: { openai: { itemId: "apc_1" } },
      output: { status: "completed", output: "ok" },
    } as UIMessage["parts"][number])).toEqual({
      type: "tool-apply_patch",
      toolCallId: "c1",
      state: "output-available",
      input: { callId: "c1" },
      output: { status: "completed", output: "ok" },
    });
  });
});

describe("stopped assistant parts", () => {
  it("removes unfinished typed tools when an assistant run settles", () => {
    const parts = [
      {
        type: "tool-grep",
        toolCallId: "grep-stuck",
        state: "input-available",
        input: { pattern: "todo" },
      },
      {
        type: "tool-bash",
        toolCallId: "bash-complete",
        state: "output-available",
        input: { command: "pwd" },
        output: { content: "/workspace", details: {} },
      },
    ] as Parameters<typeof sanitizeStoppedAssistantParts>[0];

    expect(sanitizeStoppedAssistantParts(parts)).toEqual([parts[1]]);
  });
});
