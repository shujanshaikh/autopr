import type { FileUIPart, UIMessage } from "ai";
import { Option, Predicate, Schema } from "effect";

type MessagePart = UIMessage["parts"][number];

export const PromptFileMetadata = Schema.Struct({
  autopr: Schema.Struct({ r2Key: Schema.String }),
});

export const PromptFilePart = Schema.Struct({
  type: Schema.Literal("file"),
  filename: Schema.String,
  mediaType: Schema.String,
  url: Schema.String,
  providerMetadata: PromptFileMetadata,
});

export type PromptFilePart = typeof PromptFilePart.Type;

const decodePromptFileMetadata = Schema.decodeUnknownOption(PromptFileMetadata);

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
  if (part.type !== "file") return null;
  return decodePromptFileMetadata(part.providerMetadata).pipe(
    Option.map(({ autopr }) => autopr.r2Key),
    Option.getOrNull,
  );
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
