import { useCallback, useSyncExternalStore } from "react";

type Lookup = typeof import("./file-icons/load");
type Icon = { name: string; svg: string };

let lookup: Lookup | undefined;
let lookupLoading: Promise<void> | undefined;
const icons = new Map<string, Icon>();
const iconsLoading = new Set<string>();
const subscribers = new Map<() => void, string>();

function ownValue(map: Record<string, string>, key: string) {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

export function iconNameFor(
  fileName: string,
  { DEFAULT_ICON, ICON_BY_EXTENSION, ICON_BY_FILE }: Pick<Lookup, "DEFAULT_ICON" | "ICON_BY_EXTENSION" | "ICON_BY_FILE">,
) {
  const lowerCaseName = fileName.toLowerCase();
  const byFile = ownValue(ICON_BY_FILE, lowerCaseName);
  if (byFile) return byFile;
  for (let dot = lowerCaseName.indexOf("."); dot !== -1; dot = lowerCaseName.indexOf(".", dot + 1)) {
    const extension = lowerCaseName.slice(dot + 1);
    const byExtension = extension ? ownValue(ICON_BY_EXTENSION, extension) : undefined;
    if (byExtension) return byExtension;
  }
  return DEFAULT_ICON;
}

function loadIcon({ svgLoaders }: Lookup, name: string) {
  if (icons.has(name) || iconsLoading.has(name)) return;
  const loadSvg = svgLoaders[`./svg/${name}.svg`];
  if (!loadSvg) return;
  iconsLoading.add(name);
  loadSvg().then(
    (svg) => {
      iconsLoading.delete(name);
      icons.set(name, { name, svg });
      for (const listener of subscribers.keys()) listener();
    },
    () => {
      iconsLoading.delete(name);
    },
  );
}

function requestIcon(fileName: string) {
  if (lookup) {
    loadIcon(lookup, iconNameFor(fileName, lookup));
    return;
  }
  lookupLoading ??= import("./file-icons/load").then(
    (module) => {
      lookup = module;
      for (const subscribedName of new Set(subscribers.values())) requestIcon(subscribedName);
    },
    () => {
      lookupLoading = undefined;
    },
  );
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
  const fileName = pathParts(file).name;
  const subscribe = useCallback(
    (listener: () => void) => {
      subscribers.set(listener, fileName);
      requestIcon(fileName);
      return () => {
        subscribers.delete(listener);
      };
    },
    [fileName],
  );
  const icon = useSyncExternalStore(
    subscribe,
    () => (lookup ? icons.get(iconNameFor(fileName, lookup)) : undefined),
    () => undefined,
  );

  return (
    <span
      aria-hidden="true"
      className={className}
      data-file-icon={icon?.name}
      dangerouslySetInnerHTML={icon ? { __html: icon.svg } : undefined}
    />
  );
}
