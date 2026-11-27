import { Predicate } from "effect";

/**
 * @deprecated Decode untrusted data with a `Schema` from this package, or use
 * `Predicate.isObject` from `effect` for a tiny check. Kept until agent,
 * chatgpt, backend, mobile and web stop importing it.
 */
export const isRecord: (value: unknown) => value is Record<string, unknown> = Predicate.isObject;
