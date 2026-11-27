import { Option, Schema, SchemaGetter, SchemaTransformation } from "effect";

/**
 * Text the model sends, trimmed before use. Length limits hold on both sides,
 * so the model's JSON Schema shows them, and `description` documents the field.
 */
export const TrimmedText = (minLength: number, maxLength: number, description?: string) =>
  Schema.String.annotate(description ? { description } : {}).check(Schema.isBetweenLength(minLength, maxLength)).pipe(
    Schema.decodeTo(Schema.Trimmed.check(Schema.isBetweenLength(minLength, maxLength)), SchemaTransformation.trim()),
  );

/**
 * An optional field that reads as absent when it is missing, `null`, or not a
 * `schema` value, so one odd field never fails the struct around it.
 */
export const LenientOptional = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) => {
  const decode = Schema.decodeUnknownOption(schema);
  return Schema.optional(Schema.Unknown).pipe(Schema.decodeTo(Schema.optional(Schema.toType(schema)), {
    decode: SchemaGetter.transformOptional(Option.flatMap(decode)),
    encode: SchemaGetter.passthrough(),
  }));
};
