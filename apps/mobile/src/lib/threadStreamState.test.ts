import { describe, expect, it } from "vite-plus/test";

import {
  reconcileThreadMessages,
  shouldReconnectAfterStreamError,
  type ThreadDisplayMessage,
} from "./threadStreamState";

const user = (messageId: string): ThreadDisplayMessage => ({
  messageId,
  role: "user",
  parts: [{ type: "text", text: messageId }],
});

const assistant = (parts: ThreadDisplayMessage["parts"]): ThreadDisplayMessage => ({
  messageId: "assistant-1",
  role: "assistant",
  parts,
});

describe("reconcileThreadMessages", () => {
  it("deduplicates an optimistic user message once it persists", () => {
    const persisted = [user("user-1")];
    expect(reconcileThreadMessages({
      persistedMessages: persisted,
      optimisticUserMessage: user("user-1"),
      streamingAssistantMessage: null,
      allowPersistedPartRemoval: false,
    })).toEqual(persisted);
  });

  it("merges a live assistant into its persisted placeholder", () => {
    const persistedAssistant = { ...assistant([]), metadata: { saved: true } };
    const streamingAssistant = assistant([
      { type: "reasoning", text: "Inspecting", state: "streaming" },
    ]);
    const result = reconcileThreadMessages({
      persistedMessages: [user("user-1"), persistedAssistant],
      optimisticUserMessage: null,
      streamingAssistantMessage: streamingAssistant,
      allowPersistedPartRemoval: false,
    });

    expect(result).toHaveLength(2);
    expect(result[1]?.parts).toEqual(streamingAssistant.parts);
    expect(result[1]?.metadata).toEqual({ saved: true });
  });

  it("shows a sandbox command's final result over its streamed preview", () => {
    const tool = { type: "dynamic-tool" as const, toolName: "run", toolCallId: "tool-1", input: { command: "pnpm test" } };
    const persistedAssistant = assistant([{ ...tool, state: "output-available", output: "OK exit=0 1.0s\noutput:\ndone" }]);
    const result = reconcileThreadMessages({
      persistedMessages: [persistedAssistant],
      optimisticUserMessage: null,
      streamingAssistantMessage: assistant([
        { ...tool, state: "output-available", preliminary: true, output: { text: "partial" } },
      ]),
      allowPersistedPartRemoval: false,
    });

    expect(result[0]?.parts).toBe(persistedAssistant.parts);
  });
});

describe("shouldReconnectAfterStreamError", () => {
  it("gives up on a response status the reader will not retry", () => {
    expect(shouldReconnectAfterStreamError(Object.assign(new Error("gone"), { status: 404 }))).toBe(false);
    expect(shouldReconnectAfterStreamError(Object.assign(new Error("denied"), { status: 403 }))).toBe(false);
  });

  it("reconnects after transient statuses and errors without a status", () => {
    expect(shouldReconnectAfterStreamError(Object.assign(new Error("busy"), { status: 503 }))).toBe(true);
    expect(shouldReconnectAfterStreamError(new TypeError("Network request failed"))).toBe(true);
  });
});
