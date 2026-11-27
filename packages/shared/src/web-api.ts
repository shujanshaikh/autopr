import { Option, Schema } from "effect";

/** Path of a project's web API route; `suffix` carries a sub-route or query string. */
export function projectApi(projectId: string, suffix = "") {
  return `/api/project/${encodeURIComponent(projectId)}${suffix}`;
}

/** Path of a thread's web API route; `suffix` carries a sub-route or query string. */
export function threadApi(projectId: string, threadId: string, suffix = "") {
  return projectApi(projectId, `/thread/${encodeURIComponent(threadId)}${suffix}`);
}

/**
 * Any error body the web routes return: `{ error: string }`,
 * `{ error: { code, message } }`, `{ code, error }` or `{ message }`.
 * The first shape that carries a non-empty message wins.
 */
export const WebApiErrorBody = Schema.Union([
  Schema.Struct({ error: Schema.NonEmptyString }),
  Schema.Struct({ error: Schema.Struct({ message: Schema.NonEmptyString }) }),
  Schema.Struct({ message: Schema.NonEmptyString }),
]);

export type WebApiErrorBody = typeof WebApiErrorBody.Type;

const decodeWebApiErrorBody = Schema.decodeUnknownOption(WebApiErrorBody);

/** The message of a web route error body, or undefined for any other body. */
export function responseErrorMessage(body: unknown): string | undefined {
  return decodeWebApiErrorBody(body).pipe(
    Option.map((error) => ("error" in error ? (typeof error.error === "string" ? error.error : error.error.message) : error.message)),
    Option.getOrUndefined,
  );
}
