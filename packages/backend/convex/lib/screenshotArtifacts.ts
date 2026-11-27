import { WORKSPACE_ARTIFACTS_DIR } from "@autopr/shared/workspace-artifacts";

export const MAX_PR_SCREENSHOTS = 6;
export const MAX_PR_SCREENSHOT_BYTES = 5 * 1024 * 1024;
export const SCREENSHOT_ROUTE_PREFIX = "/pr-screenshots/";

const SCREENSHOT_ID = /^[0-9a-f]{64}$/;
const CONTENT_TYPES = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
]);

export type ScreenshotFile = { fileName: string; contentType: string; sizeBytes: number };

export function artifactsDirectory(worktreePath: string) {
  return `${worktreePath.replace(/\/+$/, "")}/${WORKSPACE_ARTIFACTS_DIR}`;
}

export function selectScreenshots(
  files: ReadonlyArray<{ path: string; type: string; size: number; modifiedAt: number }>,
): ScreenshotFile[] {
  return files
    .flatMap((file) => {
      const fileName = file.path.split("/").pop() ?? "";
      const extension = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase();
      const contentType = extension && CONTENT_TYPES.get(extension);
      if (file.type !== "file" || !contentType || file.size <= 0 || file.size > MAX_PR_SCREENSHOT_BYTES) return [];
      return [{ fileName, contentType, sizeBytes: file.size, modifiedAt: file.modifiedAt }];
    })
    .sort((left, right) => left.modifiedAt - right.modifiedAt || left.fileName.localeCompare(right.fileName))
    .slice(-MAX_PR_SCREENSHOTS)
    .map(({ fileName, contentType, sizeBytes }) => ({ fileName, contentType, sizeBytes }));
}

export function isScreenshotId(value: string) {
  return SCREENSHOT_ID.test(value);
}

export function screenshotRecordingId(screenshotId: string) {
  return `screenshot-${screenshotId}`;
}

export function screenshotUrl(siteUrl: string, threadId: string, screenshotId: string) {
  return `${siteUrl.replace(/\/+$/, "")}${SCREENSHOT_ROUTE_PREFIX}${encodeURIComponent(threadId)}/${screenshotId}`;
}

export function parseScreenshotPath(pathname: string) {
  if (!pathname.startsWith(SCREENSHOT_ROUTE_PREFIX)) return null;
  const [threadId, screenshotId, ...extra] = pathname.slice(SCREENSHOT_ROUTE_PREFIX.length).split("/");
  if (!threadId || !screenshotId || extra.length > 0 || !isScreenshotId(screenshotId)) return null;
  try {
    return { threadId: decodeURIComponent(threadId), screenshotId };
  } catch {
    return null;
  }
}

export function withScreenshotsSection(body: string, screenshots: ReadonlyArray<{ fileName: string; url: string }>) {
  if (screenshots.length === 0) return body;
  const images = screenshots.map(({ fileName, url }) => `![${fileName.replace(/[[\]\\\r\n]/g, "")}](${url})`);
  return `${body.trimEnd()}\n\n## Screenshots\n\n${images.join("\n\n")}`;
}
