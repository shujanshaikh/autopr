import { Context, Effect, Option } from "effect";

import type { SandboxError } from "./errors";

const CONSULT_WINDOW_MS = 12 * 60_000;

export interface BoatAccessToken {
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly preferServer?: boolean;
}

export type BoatTokenSource = Effect.Effect<Option.Option<BoatAccessToken>, SandboxError>;

export const BoatCredentials = Context.Reference<Option.Option<BoatTokenSource>>(
  "@autopr/agent/sandbox/BoatCredentials",
  { defaultValue: Option.none },
);

export const withBoatCredentials = (source: BoatTokenSource) =>
  Effect.provideService(BoatCredentials, Option.some(source));

export interface BoatApiKey {
  readonly current: () => string;
  readonly ensureFresh: () => Promise<void>;
}

export function liveBoatApiKey(source: BoatTokenSource, initial: BoatAccessToken, now = Date.now): BoatApiKey {
  let token = initial;
  let pending: Promise<void> | undefined;
  const refresh = source.pipe(
    Effect.tap((next) => Effect.sync(() => {
      if (Option.isSome(next)) token = next.value;
    })),
    Effect.catchCause((cause) => Effect.logWarning("Could not refresh the user's Boat token; using the current one", cause)),
    Effect.asVoid,
    Effect.withSpan("BoatCredentials.refresh"),
  );
  return {
    current: () => token.accessToken,
    ensureFresh: () => {
      if (token.expiresAt - now() >= CONSULT_WINDOW_MS) return Promise.resolve();
      pending ??= Effect.runPromise(refresh).finally(() => {
        pending = undefined;
      });
      return pending;
    },
  };
}
