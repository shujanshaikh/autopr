import type { FunctionReference, FunctionReturnType, OptionalRestArgs } from "convex/server";
import { Context, Effect, type ManagedRuntime } from "effect";

import type { ActionCtx } from "../_generated/server";
import { ClientError, ConvexFailure, toThrown } from "./errors";

interface CurrentAction {
  readonly ctx: ActionCtx;
}

/** The running Convex action's `ctx`, provided by `makeActionRunner` for each call. */
export class ActionContext extends Context.Service<ActionContext, CurrentAction>()("@autopr/backend/ActionContext") {}

/** Calls the current action's `ctx`. A rejection is a `ConvexFailure`. */
export const withActionCtx = <A>(
  evaluate: (ctx: ActionCtx) => Promise<A>,
): Effect.Effect<A, ConvexFailure, ActionContext> =>
  ActionContext.use(({ ctx }) => Effect.tryPromise({ try: () => evaluate(ctx), catch: (cause) => ConvexFailure.fromCause(cause) }));

const call = withActionCtx;

type Visibility = "public" | "internal";

export const runQuery = <Query extends FunctionReference<"query", Visibility>>(
  query: Query,
  ...args: OptionalRestArgs<Query>
): Effect.Effect<FunctionReturnType<Query>, ConvexFailure, ActionContext> => call((ctx) => ctx.runQuery(query, ...args));

export const runMutation = <Mutation extends FunctionReference<"mutation", Visibility>>(
  mutation: Mutation,
  ...args: OptionalRestArgs<Mutation>
): Effect.Effect<FunctionReturnType<Mutation>, ConvexFailure, ActionContext> =>
  call((ctx) => ctx.runMutation(mutation, ...args));

export const runAction = <Action extends FunctionReference<"action", Visibility>>(
  action: Action,
  ...args: OptionalRestArgs<Action>
): Effect.Effect<FunctionReturnType<Action>, ConvexFailure, ActionContext> => call((ctx) => ctx.runAction(action, ...args));

export const runAfter = <Action extends FunctionReference<"action" | "mutation", Visibility>>(
  delayMs: number,
  action: Action,
  ...args: OptionalRestArgs<Action>
) => call((ctx) => ctx.scheduler.runAfter(delayMs, action, ...args));

/** The signed-in user's ID, or `UNAUTHORIZED`. */
export const currentUserId = Effect.gen(function* () {
  const identity = yield* call((ctx) => ctx.auth.getUserIdentity());
  if (!identity) return yield* new ClientError({ code: "UNAUTHORIZED" });
  return identity.subject;
});

/** Runs an action's program with services `R` and the action's `ctx`. */
export type ActionRunner<R> = <A, E>(ctx: ActionCtx, program: Effect.Effect<A, E, R | ActionContext>) => Promise<A>;

/**
 * Runs Effect programs for Convex action handlers on `runtime`, with the
 * handler's `ctx` as `ActionContext`. Failures are thrown as `toThrown` maps them.
 */
export function makeActionRunner<R, ER>(runtime: ManagedRuntime.ManagedRuntime<R, ER>): ActionRunner<R> {
  return (ctx, program) =>
    runtime.runPromise(program.pipe(Effect.provideService(ActionContext, { ctx }), Effect.mapError(toThrown)));
}
