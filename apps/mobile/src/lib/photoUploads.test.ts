import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createPhotoUploads } from "./photoUploads";

const HOUR = 60 * 60 * 1_000;

const asset = (name: string) => ({
  assetId: name,
  uri: `file:///${name}`,
  fileName: name,
  mimeType: name.endsWith(".png") ? "image/png" : "image/jpeg",
});

function setup() {
  const attempts: { name: string; finish: () => void; fail: (message: string) => void }[] = [];
  const upload = vi.fn((photo: { fileName: string }) => new Promise<string>((resolve, reject) => {
    attempts.push({
      name: photo.fileName,
      finish: () => resolve(`key-${photo.fileName}`),
      fail: (message) => reject(new Error(message)),
    });
  }));
  const getUrl = vi.fn(async (key: string) => `https://files.test/${key}?expires=${Date.now() + HOUR}`);
  const uploads = createPhotoUploads({ upload, getUrl });
  const attempt = (index: number) => {
    const found = attempts[index];
    if (!found) throw new Error(`Upload ${index} did not start.`);
    return found;
  };
  return { uploads, upload, getUrl, attempt, names: () => uploads.getSnapshot().photos.map((photo) => photo.fileName) };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("starts every upload on pick and sends finished photos without uploading again", async () => {
  const { uploads, upload, getUrl, attempt } = setup();
  uploads.add([asset("a.jpg"), asset("b.png")]);
  expect(upload).toHaveBeenCalledTimes(2);
  attempt(1).finish();
  attempt(0).finish();

  const { photos } = uploads.getSnapshot();
  expect(getUrl).not.toHaveBeenCalled();
  const parts = await uploads.toFileParts(photos);

  expect(parts).toEqual([
    {
      type: "file",
      filename: "a.jpg",
      mediaType: "image/jpeg",
      url: expect.stringContaining("key-a.jpg"),
      providerMetadata: { autopr: { r2Key: "key-a.jpg" } },
    },
    {
      type: "file",
      filename: "b.png",
      mediaType: "image/png",
      url: expect.stringContaining("key-b.png"),
      providerMetadata: { autopr: { r2Key: "key-b.png" } },
    },
  ]);
  expect(upload).toHaveBeenCalledTimes(2);
});

it("waits at Send only for the photo that is still uploading", async () => {
  const { uploads, upload, attempt } = setup();
  uploads.add([asset("done.jpg"), asset("slow.jpg")]);
  attempt(0).finish();
  const sent = vi.fn();
  const sending = uploads.toFileParts(uploads.getSnapshot().photos).then(sent);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(sent).not.toHaveBeenCalled();

  attempt(1).finish();
  await sending;
  expect(sent).toHaveBeenCalledOnce();
  expect(upload).toHaveBeenCalledTimes(2);
});

it("shows a failed upload, keeps the photos, and retries only the failed one at Send", async () => {
  const { uploads, upload, attempt, names } = setup();
  uploads.add([asset("good.jpg"), asset("bad.jpg")]);
  attempt(0).finish();
  attempt(1).fail("Failed to upload file");
  await vi.advanceTimersByTimeAsync(0);
  expect(uploads.getSnapshot().error).toBe("Failed to upload file");
  expect(names()).toEqual(["good.jpg", "bad.jpg"]);
  expect(upload).toHaveBeenCalledTimes(2);

  const { photos } = uploads.getSnapshot();
  const sending = uploads.toFileParts(photos);
  expect(uploads.getSnapshot().error).toBeNull();
  expect(attempt(2).name).toBe("bad.jpg");
  attempt(2).finish();
  expect((await sending).map((part) => part.filename)).toEqual(["good.jpg", "bad.jpg"]);
  expect(upload).toHaveBeenCalledTimes(3);
});

it("restores the photos after a failed Send without uploading the finished ones again", async () => {
  const { uploads, upload, attempt, names } = setup();
  uploads.add([asset("good.jpg"), asset("bad.jpg")]);
  const { photos } = uploads.getSnapshot();
  uploads.clear();
  const sending = uploads.toFileParts(photos);
  attempt(0).finish();
  attempt(1).fail("Failed to upload file");
  await expect(sending).rejects.toThrow("Failed to upload file");
  uploads.restore(photos);
  expect(names()).toEqual(["good.jpg", "bad.jpg"]);

  const retry = uploads.toFileParts(uploads.getSnapshot().photos);
  attempt(2).finish();
  expect(await retry).toHaveLength(2);
  expect(upload.mock.calls.map(([photo]) => photo.fileName)).toEqual(["good.jpg", "bad.jpg", "bad.jpg"]);
});

it("never attaches a removed photo and drops its error", async () => {
  const { uploads, attempt, names } = setup();
  uploads.add([asset("keep.jpg"), asset("removed.jpg"), asset("late.jpg")]);
  const [, removed, late] = uploads.getSnapshot().photos;
  attempt(1).fail("Failed to upload file");
  await vi.advanceTimersByTimeAsync(0);
  expect(uploads.getSnapshot().error).toBe("Failed to upload file");
  uploads.remove(removed?.id ?? "");
  uploads.remove(late?.id ?? "");
  attempt(2).fail("Failed after removal");
  await vi.advanceTimersByTimeAsync(0);
  expect(uploads.getSnapshot().error).toBeNull();
  expect(names()).toEqual(["keep.jpg"]);

  attempt(0).finish();
  const parts = await uploads.toFileParts(uploads.getSnapshot().photos);
  expect(parts.map((part) => part.filename)).toEqual(["keep.jpg"]);
});

it("asks for the link at Send, so a photo picked hours earlier still has a fresh one", async () => {
  const { uploads, attempt } = setup();
  uploads.add([asset("a.jpg")]);
  attempt(0).finish();
  await vi.advanceTimersByTimeAsync(3 * HOUR);
  const [part] = await uploads.toFileParts(uploads.getSnapshot().photos);
  expect(Number(part?.url.split("expires=")[1])).toBe(Date.now() + HOUR);
});

it("keeps the first six photos and uploads no others", () => {
  const { uploads, upload, names } = setup();
  uploads.add(["1", "2", "3", "4"].map(asset));
  uploads.add(["5", "6", "7", "8"].map(asset));
  expect(names()).toEqual(["1", "2", "3", "4", "5", "6"]);
  expect(upload).toHaveBeenCalledTimes(6);
});

it("tells nobody once the screen has unsubscribed", async () => {
  const { uploads, attempt } = setup();
  const listener = vi.fn();
  const unsubscribe = uploads.subscribe(listener);
  uploads.add([asset("a.jpg")]);
  expect(listener).toHaveBeenCalledOnce();
  unsubscribe();
  attempt(0).fail("Network request failed");
  await vi.advanceTimersByTimeAsync(0);
  expect(listener).toHaveBeenCalledOnce();
});
