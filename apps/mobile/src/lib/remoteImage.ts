import type { ImageSource } from "expo-image";

export type RemoteImageState = {
  readonly cacheKey: string | undefined;
  readonly activeUrl: string;
  readonly failedUrl: string | null;
};

export function remoteImageIdentity(url: string, cacheKey?: string): string {
  return cacheKey ?? url;
}

export function remoteImageSource(url: string, cacheKey?: string): ImageSource {
  return cacheKey ? { uri: url, cacheKey } : { uri: url };
}

export function initialRemoteImageState(url: string, cacheKey?: string): RemoteImageState {
  return { cacheKey, activeUrl: url, failedUrl: null };
}

export function resolveRemoteImageState(
  previous: RemoteImageState,
  url: string,
  cacheKey?: string,
): RemoteImageState {
  if (!cacheKey) {
    if (previous.cacheKey === undefined && previous.activeUrl === url && previous.failedUrl === null) {
      return previous;
    }
    return { cacheKey: undefined, activeUrl: url, failedUrl: null };
  }
  if (previous.cacheKey !== cacheKey) {
    return { cacheKey, activeUrl: url, failedUrl: null };
  }
  if (previous.failedUrl === previous.activeUrl && url !== previous.activeUrl) {
    return { cacheKey, activeUrl: url, failedUrl: null };
  }
  return previous;
}

export function failRemoteImageState(
  current: RemoteImageState,
  latestUrl: string,
  cacheKey?: string,
): RemoteImageState {
  if (!cacheKey || current.cacheKey !== cacheKey) {
    return current;
  }
  if (latestUrl !== current.activeUrl) {
    return { cacheKey, activeUrl: latestUrl, failedUrl: null };
  }
  if (current.failedUrl === current.activeUrl) {
    return current;
  }
  return { ...current, failedUrl: current.activeUrl };
}
