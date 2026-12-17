import { describe, expect, it } from "vite-plus/test";

import { requestText } from "./harness-prompt";

describe("requestText", () => {
  it("tells the agent how to look at an attached video", () => {
    const text = requestText("What happens here?", [{ path: "/home/user/attachments/t/1-skydive.mp4", mediaType: "video/mp4" }]);
    expect(text).toContain("- /home/user/attachments/t/1-skydive.mp4");
    expect(text).toContain("extract frames with ffmpeg");
  });
});
