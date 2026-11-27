import { Option, Schema, SchemaGetter, SchemaTransformation } from "effect";

export const TrimmedText = (minLength: number, maxLength: number, description?: string) =>
  Schema.String.annotate(description ? { description } : {}).check(Schema.isBetweenLength(minLength, maxLength)).pipe(
    Schema.decodeTo(Schema.Trimmed.check(Schema.isBetweenLength(minLength, maxLength)), SchemaTransformation.trim()),
  );

export const LenientOptional = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) => {
  const decode = Schema.decodeUnknownOption(schema);
  return Schema.optional(Schema.Unknown).pipe(Schema.decodeTo(Schema.optional(Schema.toType(schema)), {
    decode: SchemaGetter.transformOptional(Option.flatMap(decode)),
    encode: SchemaGetter.passthrough(),
  }));
};
