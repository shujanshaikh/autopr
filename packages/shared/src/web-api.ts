import { Option, Schema } from "effect";

export function projectApi(projectId: string, suffix = "") {
  return `/api/project/${encodeURIComponent(projectId)}${suffix}`;
}

export function threadApi(projectId: string, threadId: string, suffix = "") {
  return projectApi(projectId, `/thread/${encodeURIComponent(threadId)}${suffix}`);
}

export const WebApiErrorBody = Schema.Union([
  Schema.Struct({ error: Schema.NonEmptyString }),
  Schema.Struct({ error: Schema.Struct({ message: Schema.NonEmptyString }) }),
  Schema.Struct({ message: Schema.NonEmptyString }),
]);

export type WebApiErrorBody = typeof WebApiErrorBody.Type;

const decodeWebApiErrorBody = Schema.decodeUnknownOption(WebApiErrorBody);

export function responseErrorMessage(body: unknown): string | undefined {
  return decodeWebApiErrorBody(body).pipe(
    Option.map((error) => ("error" in error ? (typeof error.error === "string" ? error.error : error.error.message) : error.message)),
    Option.getOrUndefined,
  );
}
