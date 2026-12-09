// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { UIMessage } from "ai";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("#/lib/user-preferences", () => ({
  useUserPreferences: () => ({ preferences: { scrollMessagesToTop: false }, loaded: true, update: vi.fn() }),
}));

import { ThreadMessages } from "./thread-messages";

afterEach(cleanup);

const tool = (id: string) => ({
  type: "dynamic-tool",
  toolName: "bash",
  toolCallId: id,
  state: "output-available",
  input: { command: "pnpm test" },
  output: "ok",
}) as const;

const turn: UIMessage[] = [
  { id: "user-1", role: "user", parts: [{ type: "text", text: "Clean up the branch" }] },
  {
    id: "assistant-1",
    role: "assistant",
    parts: [
      { type: "text", text: "I'll read the diff first." },
      tool("call-1"),
      { type: "text", text: "The checks pass. I'll commit it." },
      tool("call-2"),
      { type: "text", text: "I removed 51 lines and pushed the result." },
    ],
  },
];

function renderTurn(messages: UIMessage[], activeAssistantMessageId?: string) {
  render(
    <ThreadMessages
      messages={messages}
      ready
      awaitingAgentResponse={false}
      activeAssistantMessageId={activeAssistantMessageId}
      activeRunStartedAt={activeAssistantMessageId ? 1_000 : undefined}
      onSubmitMessage={() => {}}
      diffEntries={[]}
      workspaceChangedFiles={[]}
    />,
  );
}

describe("ThreadMessages progress notes", () => {
  it("keeps only the final reply in view and moves earlier notes into the run steps", () => {
    renderTurn(turn);

    expect(screen.getByText("I removed 51 lines and pushed the result.")).toBeTruthy();
    expect(screen.queryByText("I'll read the diff first.")).toBeNull();
    expect(screen.queryByText("The checks pass. I'll commit it.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Toggle run details/ }));
    const [firstTool, secondTool] = screen.getAllByText("command=pnpm test");
    const inOrder = [screen.getByText("I'll read the diff first."), firstTool, screen.getByText("The checks pass. I'll commit it."), secondTool];
    for (let i = 1; i < inOrder.length; i++) {
      expect(inOrder[i - 1].compareDocumentPosition(inOrder[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("keeps the latest note in view while a tool runs after it", () => {
    const running = turn.map((message) => message.id === "assistant-1"
      ? { ...message, parts: [...message.parts.slice(0, 4), { type: "text" as const, text: "", state: "streaming" as const }] }
      : message);
    renderTurn(running, "assistant-1");

    expect(screen.getByText("The checks pass. I'll commit it.")).toBeTruthy();
    expect(screen.queryByText("I'll read the diff first.")).toBeNull();
  });
});
