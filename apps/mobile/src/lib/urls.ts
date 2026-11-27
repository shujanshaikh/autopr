import { mobileConfig } from "../config";

const OPENABLE_SCHEMES = new Set(["https:", "mailto:"]);

const R2_HOST_SUFFIX = ".r2.cloudflarestorage.com";

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
}

export function externalUrlForOpen(raw: string): URL | null {
  const url = parseUrl(raw);
  return url !== null && OPENABLE_SCHEMES.has(url.protocol) ? url : null;
}

function configuredHost(value: string): string | null {
  if (!value) return null;
  return parseUrl(value)?.hostname.toLowerCase() ?? null;
}

function convexSiteHost(convexHost: string | null): string | null {
  const suffix = ".convex.cloud";
  if (!convexHost || !convexHost.endsWith(suffix)) return null;
  return `${convexHost.slice(0, -suffix.length)}.convex.site`;
}

function hostMatches(hostname: string, entry: string): boolean {
  if (entry.startsWith(".")) {
    return hostname === entry.slice(1) || hostname.endsWith(entry);
  }
  return hostname === entry;
}

export function trustedImageHosts(): string[] {
  const convexHost = configuredHost(mobileConfig.convexUrl);
  return [
    configuredHost(mobileConfig.attachmentOrigin),
    configuredHost(mobileConfig.webUrl),
    convexHost,
    convexSiteHost(convexHost),
    R2_HOST_SUFFIX,
    ...mobileConfig.trustedFileHosts,
  ].filter((host): host is string => host !== null);
}

export function isFirstPartyImageUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith("data:image/")) return true;
  const url = parseUrl(trimmed);
  if (!url || url.protocol !== "https:") return false;
  const hostname = url.hostname.toLowerCase();
  return trustedImageHosts().some((entry) => hostMatches(hostname, entry));
}

export function imageHostLabel(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith("data:")) return "embedded data";
  return parseUrl(trimmed)?.hostname ?? "";
}

export function trustedAttachmentImageUrl(
  value: string,
  trustedOrigin = mobileConfig.attachmentOrigin,
) {
  if (!trustedOrigin) return null;

  try {
    const url = new URL(value);
    const allowed = new URL(trustedOrigin);
    return url.protocol === "https:"
      && allowed.protocol === "https:"
      && url.origin === allowed.origin
      ? value
      : null;
  } catch {
    return null;
  }
}
