// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { type AttachmentsContext, PromptInputProvider, usePromptInputAttachments } from "./prompt-input";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PromptInputProvider", () => {
  it("creates one object URL per added file even when React replays state updaters", () => {
    let createdUrls = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:file-${++createdUrls}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let attachments: AttachmentsContext | undefined;
    function Probe() {
      attachments = usePromptInputAttachments();
      return null;
    }

    render(<StrictMode><PromptInputProvider><Probe /></PromptInputProvider></StrictMode>);
    act(() => attachments?.add([new File(["a"], "a.png", { type: "image/png" }), new File(["b"], "b.png", { type: "image/png" })]));

    expect(createdUrls).toBe(2);
    expect(attachments?.files.map((file) => file.url)).toEqual(["blob:file-1", "blob:file-2"]);
  });
});
