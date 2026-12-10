"use node";

import { DockLink, DockRelayError, pollNext } from "@autopr/agent/sandbox";
import { ConvexError } from "convex/values";
import { Effect, Option, Predicate } from "effect";

import { internal } from "../_generated/api";
import { ActionContext } from "./action";

const relayError = (cause: unknown) => {
  const data: unknown = cause instanceof ConvexError ? cause.data : undefined;
  const code = Predicate.hasProperty(data, "code") && Predicate.isString(data.code) ? data.code : undefined;
  return new DockRelayError({ message: Predicate.isError(cause) ? cause.message : String(cause), code, cause });
};

const relayCall = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: relayError });

export const withDevices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  ActionContext.use(({ ctx }) => Effect.provideService(effect, DockLink, Option.some({
    connection: (call) => relayCall(() => ctx.runQuery(internal.dock.deviceConnectionInternal, call)),
    send: (call) => relayCall(() => ctx.runMutation(internal.dock.sendCallInternal, call)),
    next: pollNext((call) => relayCall(() => ctx.runQuery(internal.dock.readCallInternal, call))),
    cancel: (call) => relayCall(() => ctx.runMutation(internal.dock.cancelCallInternal, call)),
  })));
