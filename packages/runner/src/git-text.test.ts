import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { describe, expect } from "vite-plus/test";

import { parseGeneratedMetadata } from "./generated-git-metadata";

describe("generated Git metadata", () => {
  it.effect("parses JSON metadata from plain text replies", () => Effect.gen(function* () {
    const schema = Schema.Struct({ title: Schema.String });

    expect(yield* parseGeneratedMetadata('```json\n{"title":"Fix thread titles"}\n```', schema)).toEqual({
      title: "Fix thread titles",
    });
    expect(
      yield* parseGeneratedMetadata(
        'Generated metadata:\n{"title":"Improve branch naming"}\nDone.',
        schema,
      ),
    ).toEqual({ title: "Improve branch naming" });
  }));
});
