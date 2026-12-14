import { Predicate } from "effect";

export const MOBILE_AUTH_REDIRECT_URI = "autopr://auth/callback";

export function projectApi(projectId: string, suffix = "") {
  return `/api/project/${encodeURIComponent(projectId)}${suffix}`;
}

export function threadApi(projectId: string, threadId: string, suffix = "") {
  return projectApi(projectId, `/thread/${encodeURIComponent(threadId)}${suffix}`);
}

const isNonEmptyString = (value: unknown): value is string => Predicate.isString(value) && value.length > 0;

export function responseErrorMessage(body: unknown): string | undefined {
  if (!Predicate.isObject(body)) return undefined;
  if (isNonEmptyString(body.error)) return body.error;
  if (Predicate.isObject(body.error) && isNonEmptyString(body.error.message)) return body.error.message;
  if (isNonEmptyString(body.message)) return body.message;
  return undefined;
}
