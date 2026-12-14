import type { Auth } from "convex/server";
import { Context, Effect } from "effect";
import { MixedScheduler } from "effect/Scheduler";

import type { DatabaseReader, DatabaseWriter, MutationCtx, QueryCtx } from "../_generated/server";
import { ClientError, ConvexFailure, toThrown } from "./errors";

export class ConvexAuth extends Context.Service<ConvexAuth, { readonly auth: Auth }>()("@autopr/backend/ConvexAuth") {}

export class QueryContext extends Context.Service<QueryContext, { readonly ctx: QueryCtx }>()("@autopr/backend/QueryContext") {}

export class MutationContext extends Context.Service<MutationContext, { readonly ctx: MutationCtx }>()(
  "@autopr/backend/MutationContext",
) {}

export type QueryServices = QueryContext | ConvexAuth;
export type MutationServices = MutationContext | QueryServices;

export const convexPromise = <A>(evaluate: () => Promise<A>): Effect.Effect<A, ConvexFailure> =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => ConvexFailure.fromCause(cause) });

export const withQueryCtx = <A>(evaluate: (ctx: QueryCtx) => Promise<A>): Effect.Effect<A, ConvexFailure, QueryContext> =>
  QueryContext.use(({ ctx }) => convexPromise(() => evaluate(ctx)));

export const withMutationCtx = <A>(
  evaluate: (ctx: MutationCtx) => Promise<A>,
): Effect.Effect<A, ConvexFailure, MutationContext> => MutationContext.use(({ ctx }) => convexPromise(() => evaluate(ctx)));

export const dbRead = <A>(evaluate: (db: DatabaseReader) => Promise<A>) => withQueryCtx((ctx) => evaluate(ctx.db));

export const dbWrite = <A>(evaluate: (db: DatabaseWriter) => Promise<A>) => withMutationCtx((ctx) => evaluate(ctx.db));

export const currentIdentity = ConvexAuth.use(({ auth }) => convexPromise(async () => {
  const identity = await auth.getUserIdentity();
  if (identity?.issuer?.startsWith("https://api.workos.com/")) {
    const clientId = process.env.WORKOS_CLIENT_ID;
    if (!clientId || identity.client_id !== clientId) return null;
  }
  return identity;
}));

export const currentUserId: Effect.Effect<string, ClientError | ConvexFailure, ConvexAuth> = Effect.gen(function* () {
  const identity = yield* currentIdentity;
  if (!identity) return yield* new ClientError({ code: "UNAUTHORIZED" });
  return identity.subject;
});

const scheduler = new MixedScheduler("sync");

export const runConvexEffect = <A, E>(program: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.mapError(program, toThrown), { scheduler });

export const runQueryHandler = <A, E>(ctx: QueryCtx, program: Effect.Effect<A, E, QueryServices>): Promise<A> =>
  runConvexEffect(program.pipe(
    Effect.provideService(QueryContext, { ctx }),
    Effect.provideService(ConvexAuth, { auth: ctx.auth }),
  ));

export const runMutationHandler = <A, E>(ctx: MutationCtx, program: Effect.Effect<A, E, MutationServices>): Promise<A> =>
  runConvexEffect(program.pipe(
    Effect.provideService(MutationContext, { ctx }),
    Effect.provideService(QueryContext, { ctx }),
    Effect.provideService(ConvexAuth, { auth: ctx.auth }),
  ));
