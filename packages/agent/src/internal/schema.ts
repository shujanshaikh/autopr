import { Schema, SchemaTransformation } from "effect";

/**
 * Text the model sends, trimmed before use. Length limits hold on both sides,
 * so the model's JSON Schema shows them, and `description` documents the field.
 */
export const TrimmedText = (minLength: number, maxLength: number, description?: string) =>
  Schema.String.annotate(description ? { description } : {}).check(Schema.isBetweenLength(minLength, maxLength)).pipe(
    Schema.decodeTo(Schema.Trimmed.check(Schema.isBetweenLength(minLength, maxLength)), SchemaTransformation.trim()),
  );
