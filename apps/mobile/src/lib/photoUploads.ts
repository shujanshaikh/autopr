import { promptFilePart, type PromptFilePart } from "@autopr/shared/prompt-file-part";
import type { ImagePickerAsset } from "expo-image-picker";

export const MAX_PHOTOS = 6;

export type PendingPhoto = {
  id: string;
  uri: string;
  fileName: string;
  mediaType: string;
};

type PhotoUpload = { key: Promise<string>; error?: string };

export function createPhotoUploads({ upload, getUrl }: {
  upload: (photo: PendingPhoto) => Promise<string>;
  getUrl: (key: string) => Promise<string>;
}) {
  const uploads = new Map<string, PhotoUpload>();
  const listeners = new Set<() => void>();
  let snapshot: { photos: PendingPhoto[]; error: string | null } = { photos: [], error: null };

  const publish = (photos = snapshot.photos) => {
    const error = photos.map((photo) => uploads.get(photo.id)?.error).find((message) => message !== undefined) ?? null;
    if (photos === snapshot.photos && error === snapshot.error) return;
    snapshot = { photos, error };
    for (const listener of listeners) listener();
  };

  const start = (photo: PendingPhoto) => {
    const existing = uploads.get(photo.id);
    if (existing && existing.error === undefined) return existing.key;
    const started: PhotoUpload = { key: upload(photo) };
    uploads.set(photo.id, started);
    started.key.catch((cause: unknown) => {
      started.error = cause instanceof Error ? cause.message : `Could not upload ${photo.fileName}.`;
      publish();
    });
    return started.key;
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    add: (assets: Pick<ImagePickerAsset, "assetId" | "uri" | "fileName" | "mimeType">[]) => {
      const added = assets.map((asset, index) => ({
        id: `${Date.now()}:${index}:${asset.assetId ?? asset.uri}`,
        uri: asset.uri,
        fileName: asset.fileName ?? `image-${Date.now()}-${index + 1}.jpg`,
        mediaType: asset.mimeType ?? "image/jpeg",
      })).slice(0, MAX_PHOTOS - snapshot.photos.length);
      added.forEach(start);
      publish([...snapshot.photos, ...added]);
    },
    remove: (id: string) => {
      uploads.delete(id);
      publish(snapshot.photos.filter((photo) => photo.id !== id));
    },
    clear: () => publish([]),
    restore: (photos: PendingPhoto[]) => {
      if (snapshot.photos.length === 0) publish(photos);
    },
    toFileParts: async (photos: PendingPhoto[]): Promise<PromptFilePart[]> => {
      const pending = photos.map((photo) => ({ photo, key: start(photo) }));
      publish();
      return await Promise.all(pending.map(async ({ photo, key }) => {
        const r2Key = await key;
        const url = await getUrl(r2Key);
        return promptFilePart({ filename: photo.fileName, mediaType: photo.mediaType, url, r2Key });
      }));
    },
  };
}
