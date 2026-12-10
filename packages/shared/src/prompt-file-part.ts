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

export function withR2Key(part: FileUIPart, r2Key: string): FileUIPart {
  const autopr = Predicate.isObject(part.providerMetadata?.autopr) ? part.providerMetadata.autopr : {};
  return {
    ...part,
    providerMetadata: { ...part.providerMetadata, autopr: { ...autopr, r2Key } },
  };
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
