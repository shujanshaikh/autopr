"use node";

import { DockLink, DockRelayError, pollNext } from "@autopr/agent/sandbox";
import { Effect, Option } from "effect";

import { internal } from "../_generated/api";
import { ActionContext } from "./action";

const relayCall = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: (cause) => DockRelayError.fromCause(cause) });

export const withDevices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  ActionContext.use(({ ctx }) => Effect.provideService(effect, DockLink, Option.some({
    connection: (call) => relayCall(() => ctx.runQuery(internal.dock.deviceConnectionInternal, call)),
    send: (call) => relayCall(() => ctx.runMutation(internal.dock.sendCallInternal, call)),
    next: pollNext((call) => relayCall(() => ctx.runQuery(internal.dock.readCallInternal, call))),
    cancel: (call) => relayCall(() => ctx.runMutation(internal.dock.cancelCallInternal, call)),
  })));
