import { describe, expect, it } from "vite-plus/test";

import { requestText } from "./harness-prompt";

describe("requestText", () => {
  it("lists attached files by their path on the machine", () => {
    expect(requestText(" Fix it ", [{ path: "/home/user/attachments/t/1-bug.png", mediaType: "image/png" }]))
      .toBe("Fix it\n\nAttached files, saved on this machine:\n- /home/user/attachments/t/1-bug.png");
  });

  it("tells the agent how to look at an attached video", () => {
    const text = requestText("What happens here?", [{ path: "/home/user/attachments/t/1-skydive.mp4", mediaType: "video/mp4" }]);
    expect(text).toContain("- /home/user/attachments/t/1-skydive.mp4");
    expect(text).toContain("extract frames with ffmpeg");
  });
});
