import type { FileUIPart, UIMessage } from "ai";
import { Predicate } from "effect";

type MessagePart = UIMessage["parts"][number];

export type PromptFilePart = {
  readonly type: "file";
  readonly filename: string;
  readonly mediaType: string;
  readonly url: string;
  readonly providerMetadata: { readonly autopr: { readonly r2Key: string } };
};

export function promptFilePart(file: { filename: string; mediaType: string; url: string; r2Key: string }): PromptFilePart {
  return {
    type: "file",
    filename: file.filename,
    mediaType: file.mediaType,
    url: file.url,
    providerMetadata: { autopr: { r2Key: file.r2Key } },
  };
}

export function r2KeyOf(part: MessagePart): string | null {
  if (part.type !== "file" || !Predicate.isObject(part.providerMetadata)) return null;
  const autopr = part.providerMetadata.autopr;
  return Predicate.isObject(autopr) && Predicate.isString(autopr.r2Key) ? autopr.r2Key : null;
}

export function withR2Key(part: FileUIPart, r2Key: string, size?: number): FileUIPart {
  const autopr = Predicate.isObject(part.providerMetadata?.autopr) ? part.providerMetadata.autopr : {};
  return {
    ...part,
    providerMetadata: { ...part.providerMetadata, autopr: { ...autopr, r2Key, ...(size === undefined ? {} : { size }) } },
  };
}

export function fileSizeOf(part: MessagePart): number | null {
  if (part.type !== "file" || !Predicate.isObject(part.providerMetadata)) return null;
  const autopr = part.providerMetadata.autopr;
  return Predicate.isObject(autopr) && Predicate.isNumber(autopr.size) ? autopr.size : null;
}

export const PROMPT_ATTACHMENT_ACCEPT = "image/*,video/*";
export const MAX_VIDEO_BYTES = 50 * 1_024 * 1_024;

export const isVideo = (mediaType: string) => mediaType.startsWith("video/");
export const isPromptAttachment = (mediaType: string) => mediaType.startsWith("image/") || isVideo(mediaType);

export function attachmentTooLarge(file: { readonly type: string; readonly size: number }) {
  return isVideo(file.type) && file.size > MAX_VIDEO_BYTES ? "Videos can be at most 50 MB." : null;
}

export function stripAutoprMetadata(part: MessagePart): MessagePart {
  if (part.type !== "file" || !Predicate.isObject(part.providerMetadata)) return part;

  const providerMetadata = { ...part.providerMetadata };
  delete providerMetadata.autopr;
  return {
    ...part,
    providerMetadata: Object.keys(providerMetadata).length > 0 ? providerMetadata : undefined,
  };
}
