import { describe, expect, it } from "vite-plus/test";

import {
  artifactsDirectory,
  MAX_PR_SCREENSHOT_BYTES,
  MAX_PR_SCREENSHOTS,
  parseScreenshotPath,
  screenshotUrl,
  selectScreenshots,
  withScreenshotsSection,
} from "./screenshotArtifacts";

const id = "a".repeat(64);
const file = (path: string, modifiedAt = 1, size = 10, type = "file") => ({ path, type, size, modifiedAt });

describe("selectScreenshots", () => {
  it("keeps bounded image files in capture order", () => {
    const files = [
      file("/repo/.autopr/artifacts/notes.md"),
      file("/repo/.autopr/artifacts/constructor"),
      file("/repo/.autopr/artifacts/huge.png", 2, MAX_PR_SCREENSHOT_BYTES + 1),
      file("/repo/.autopr/artifacts/empty.png", 2, 0),
      file("/repo/.autopr/artifacts/nested.png", 2, 10, "directory"),
      file("/repo/.autopr/artifacts/before.JPG", 1),
      file("after.webp", 3),
    ];
    expect(selectScreenshots(files)).toEqual([
      { fileName: "before.JPG", contentType: "image/jpeg" },
      { fileName: "after.webp", contentType: "image/webp" },
    ]);
  });

  it("keeps only the latest screenshots when there are too many", () => {
    const files = Array.from({ length: MAX_PR_SCREENSHOTS + 2 }, (_, index) => file(`shot-${index}.png`, index));
    const selected = selectScreenshots(files).map(({ fileName }) => fileName);
    expect(selected).toHaveLength(MAX_PR_SCREENSHOTS);
    expect(selected[0]).toBe("shot-2.png");
    expect(selected[selected.length - 1]).toBe(`shot-${MAX_PR_SCREENSHOTS + 1}.png`);
  });
});

describe("screenshot links", () => {
  it("round-trips a public screenshot URL and rejects anything else", () => {
    const url = new URL(screenshotUrl("https://happy-cat.convex.site/", "thread 1", id));
    expect(url.href).toBe(`https://happy-cat.convex.site/pr-screenshots/thread%201/${id}`);
    expect(parseScreenshotPath(url.pathname)).toEqual({ threadId: "thread 1", screenshotId: id });

    expect(parseScreenshotPath(`/pr-screenshots/thread-1/${id.slice(1)}`)).toBeNull();
    expect(parseScreenshotPath(`/pr-screenshots/thread-1/${id}/extra`)).toBeNull();
    expect(parseScreenshotPath(`/pr-screenshots/%E0%A4%A/${id}`)).toBeNull();
    expect(parseScreenshotPath(`/recordings/thread-1/${id}`)).toBeNull();
  });

  it("appends a Screenshots section only when there are screenshots", () => {
    expect(withScreenshotsSection("Body\n", [])).toBe("Body\n");
    expect(withScreenshotsSection("Body\n\n", [{ fileName: "a]b.png", url: "https://x/1" }, { fileName: "c.png", url: "https://x/2" }]))
      .toBe("Body\n\n## Screenshots\n\n![ab.png](https://x/1)\n\n![c.png](https://x/2)");
  });

  it("gives each thread its own artifacts directory inside the workspace", () => {
    expect(artifactsDirectory("/home/daytona/repos/widget/", "thread-1")).toBe("/home/daytona/repos/widget/.autopr/artifacts/thread-1");
    expect(artifactsDirectory("/home/daytona/repos/widget", "../thread 2")).toBe("/home/daytona/repos/widget/.autopr/artifacts/___thread_2");
  });
});
