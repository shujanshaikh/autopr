import { useSyncExternalStore } from "react";

type GetIcon = typeof import("material-file-icons").getIcon;

let getIcon: GetIcon | undefined;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

function loadIcons() {
  loading ??= import("material-file-icons").then(
    (icons) => {
      getIcon = icons.getIcon;
      for (const listener of listeners) listener();
    },
    () => {
      loading = undefined;
    },
  );
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  loadIcons();
  return () => {
    listeners.delete(listener);
  };
}

export function pathParts(path: string): { name: string; dir: string } {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "") || path;
  const index = normalized.lastIndexOf("/");
  if (index === -1) {
    return { name: normalized, dir: "" };
  }
  return {
    name: normalized.slice(index + 1) || normalized,
    dir: normalized.slice(0, index),
  };
}

export function FileTypeIcon({ file, className }: { file: string; className?: string }) {
  const lookup = useSyncExternalStore(subscribe, () => getIcon, () => undefined);
  const icon = lookup?.(pathParts(file).name);

  return (
    <span
      aria-hidden="true"
      className={className}
      data-file-icon={icon?.name}
      dangerouslySetInnerHTML={icon ? { __html: icon.svg } : undefined}
    />
  );
}
