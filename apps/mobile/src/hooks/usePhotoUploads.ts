import { api } from "@autopr/backend/convex/_generated/api";
import { useUploadFile } from "@convex-dev/r2/react";
import { useConvex } from "convex/react";
import { useState, useSyncExternalStore } from "react";

import { createPhotoUploads } from "../lib/photoUploads";

export function usePhotoUploads() {
  const uploadFile = useUploadFile(api.imageUploads);
  const convex = useConvex();
  const [uploads] = useState(() => createPhotoUploads({
    upload: async (photo) => {
      const response = await fetch(photo.uri);
      if (!response.ok) throw new Error(`Could not read ${photo.fileName}.`);
      const blob = await response.blob();
      return await uploadFile(Object.assign(blob, { name: photo.fileName, lastModified: Date.now() }) as File);
    },
    getUrl: (key) => convex.query(api.imageUploads.getUrl, { key }),
  }));
  const { photos, error } = useSyncExternalStore(uploads.subscribe, uploads.getSnapshot);
  return { uploads, photos, photoError: error };
}
