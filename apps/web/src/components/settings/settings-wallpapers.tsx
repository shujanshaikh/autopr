import { api } from "@autopr/backend/convex/_generated/api";
import type { WallpaperEffect } from "@autopr/backend/convex/lib/userPreferences";
import { MAX_WALLPAPER_BYTES, MAX_WALLPAPERS, WALLPAPER_ACCEPT } from "@autopr/backend/convex/lib/wallpapers";
import { useUploadFile } from "@convex-dev/r2/react";
import { useMutation, useQuery } from "convex/react";
import { Ban, Trash, Upload } from "@autopr/ui/components/icons";
import { useRef, useState } from "react";

import { SettingsRow, SettingsSection } from "#/components/settings/settings-section";
import { SettingsSelect } from "#/components/settings/settings-select";
import { TileRadio } from "#/components/settings/tile-radio";
import { Wallpaper } from "#/components/wallpaper";
import { useUserPreferences } from "#/lib/user-preferences";
import { useWallpaper } from "#/lib/wallpaper";
import { driveErrorMessage } from "./settings-drive";

const EFFECT_OPTIONS = [
  { value: "none", label: "None" },
  { value: "dither", label: "Dither" },
  { value: "blur", label: "Blur" },
  { value: "grayscale", label: "Grayscale" },
] as const satisfies readonly { value: WallpaperEffect; label: string }[];
const NO_WALLPAPERS: string[] = [];

function WallpaperTile({ wallpaperKey, label, checked, onSelect, onDelete }: {
  wallpaperKey: string;
  label: string;
  checked: boolean;
  onSelect: () => void;
  onDelete: () => void;
}) {
  const url = useQuery(api.wallpapers.url, { key: wallpaperKey });
  return (
    <div className="group/wallpaper relative">
      <TileRadio name="wallpaper" label={label} checked={checked} onSelect={onSelect}>
        <span className="block aspect-[3/2] w-full bg-muted">
          {url ? <img src={url} alt="" className="size-full object-cover" /> : null}
        </span>
      </TileRadio>
      <button
        type="button"
        aria-label={`Delete ${label}`}
        title="Delete wallpaper"
        onClick={onDelete}
        className="absolute top-1 right-1 inline-flex size-6 items-center justify-center rounded-md bg-background/85 text-muted-foreground opacity-0 outline-none transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50 group-hover/wallpaper:opacity-100 pointer-coarse:opacity-100"
      >
        <Trash className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

export function WallpaperSettings() {
  const { preferences, loaded, update } = useUserPreferences();
  const settings = useQuery(api.userSettings.get, {});
  const { key: activeKey, url } = useWallpaper();
  const uploadFile = useUploadFile(api.imageUploads);
  const add = useMutation(api.wallpapers.add);
  const select = useMutation(api.wallpapers.select).withOptimisticUpdate((store, { key }) => {
    const current = store.getQuery(api.userSettings.get, {});
    if (current) store.setQuery(api.userSettings.get, {}, { ...current, activeWallpaperKey: key });
  });
  const remove = useMutation(api.wallpapers.remove);
  const inputRef = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number>();
  const [error, setError] = useState<string>();
  const wallpapers = settings?.wallpaperKeys ?? NO_WALLPAPERS;
  const full = wallpapers.length >= MAX_WALLPAPERS;

  const run = async (change: () => Promise<unknown>) => {
    setError(undefined);
    try {
      await change();
    } catch (cause) {
      setError(driveErrorMessage(cause));
    }
  };
  const upload = async (file: File | undefined) => {
    if (!file) return;
    if (!WALLPAPER_ACCEPT.split(",").includes(file.type)) {
      setError("Choose a PNG, JPEG, WebP, AVIF or GIF image.");
      return;
    }
    if (file.size > MAX_WALLPAPER_BYTES) {
      setError("Wallpapers can be at most 15 MB.");
      return;
    }
    setProgress(0);
    await run(async () => {
      const key = await uploadFile(file, {
        onProgress: ({ loaded: sent, total }) => setProgress(Math.floor((sent / total) * 100)),
      });
      await add({ key });
    });
    setProgress(undefined);
  };

  return (
    <div className="flex flex-col gap-2.5">
      <SettingsSection title="Background">
        {activeKey && url ? (
          <div className="relative h-44 bg-background">
            <Wallpaper key={activeKey} url={url} effect={preferences.wallpaperEffect} />
          </div>
        ) : null}
        <SettingsRow
          label="Home background"
          description={full ? `You have ${MAX_WALLPAPERS} wallpapers. Delete one to add another.` : "An image or GIF behind the new thread page."}
        >
          <input
            ref={inputRef}
            type="file"
            hidden
            aria-label="Upload wallpaper"
            accept={WALLPAPER_ACCEPT}
            onChange={(event) => {
              void upload(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
          <button
            type="button"
            disabled={!loaded || full || progress !== undefined}
            onClick={() => inputRef.current?.click()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 px-3 text-xs font-medium tabular-nums text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
          >
            <Upload className="size-3.5" aria-hidden="true" />
            {progress === undefined ? "Upload" : `Uploading ${progress}%`}
          </button>
        </SettingsRow>
        <SettingsRow label="Background effect">
          <SettingsSelect
            label="Background effect"
            value={preferences.wallpaperEffect}
            options={EFFECT_OPTIONS}
            disabled={!loaded}
            onChange={(wallpaperEffect) => void run(() => update({ wallpaperEffect }))}
          />
        </SettingsRow>
        {wallpapers.length > 0 ? (
          <div className="flex flex-col gap-3 px-4 py-3">
            <div>
              <p className="text-[13px] font-medium text-foreground">Your wallpapers</p>
              <p className="mt-0.5 text-xs leading-5 text-muted-foreground">Synced to every device you sign in on.</p>
            </div>
            <div role="radiogroup" aria-label="Your wallpapers" className="grid grid-cols-3 gap-3 sm:grid-cols-5">
              <TileRadio name="wallpaper" label="None" checked={!activeKey} onSelect={() => void run(() => select({ key: null }))}>
                <span className="grid aspect-[3/2] w-full place-items-center text-muted-foreground">
                  <Ban className="size-4" aria-hidden="true" />
                </span>
              </TileRadio>
              {wallpapers.map((key, index) => (
                <WallpaperTile
                  key={key}
                  wallpaperKey={key}
                  label={`Wallpaper ${index + 1}`}
                  checked={key === activeKey}
                  onSelect={() => void run(() => select({ key }))}
                  onDelete={() => void run(() => remove({ key }))}
                />
              ))}
            </div>
          </div>
        ) : null}
      </SettingsSection>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
