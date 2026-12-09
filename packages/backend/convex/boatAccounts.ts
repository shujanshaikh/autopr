import { v } from "convex/values";
import { Clock, Effect, Option } from "effect";

import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { runMutation, runQuery } from "./lib/action";
import { hashAgentPersistenceToken, requireAgentPersistenceGrant, sha256Hex } from "./lib/agentPersistence";
import { BOAT_REFRESH_LEASE_MS, BOAT_REFRESH_MARGIN_MS, type BoatAccessToken, freshBoatToken } from "./lib/boatAccount";
import { BOAT_REQUIRED_SCOPES, BoatOAuth } from "./lib/boatOAuth";
import { ClientError, reportAs } from "./lib/errors";
import { currentUserId, dbRead, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { runDefaultAction } from "./lib/runtime";

const tokensValidator = v.object({
  accessToken: v.string(),
  refreshToken: v.string(),
  expiresAt: v.number(),
  scope: v.string(),
});

const accessTokenValidator = v.union(v.null(), v.object({ accessToken: v.string(), expiresAt: v.number(), preferServer: v.boolean() }));

const findAccount = (authorId: string) =>
  dbRead((db) => db.query("boatAccounts").withIndex("by_author", (q) => q.eq("authorId", authorId)).unique());

const findWithRefreshToken = Effect.fnUntraced(function* (authorId: string, refreshToken: string) {
  const account = yield* findAccount(authorId);
  return account?.tokens?.refreshToken === refreshToken ? account : null;
});

const serverAvailable = Effect.sync(() => Boolean(process.env.BOAT_API_KEY));

const reportBoat = reportAs("BOAT_CONNECTION_FAILED");

export const status = query({
  args: {},
  returns: v.union(
    v.object({ connected: v.literal(false), revoked: v.boolean(), serverAvailable: v.boolean() }),
    v.object({
      connected: v.literal(true),
      serverAvailable: v.boolean(),
      preferServer: v.boolean(),
      login: v.optional(v.string()),
      email: v.optional(v.string()),
      scope: v.string(),
      connectedAt: v.number(),
    }),
  ),
  handler: (ctx) => runQueryHandler(ctx, Effect.gen(function* () {
    const account = yield* findAccount(yield* currentUserId);
    const server = yield* serverAvailable;
    if (!account?.tokens) return { connected: false as const, revoked: Boolean(account), serverAvailable: server };
    return {
      connected: true as const,
      serverAvailable: server,
      preferServer: server && account.preferServer === true,
      login: account.login,
      email: account.email,
      scope: account.tokens.scope,
      connectedAt: account.connectedAt,
    };
  })),
});

export const setPreferServer = mutation({
  args: { preferServer: v.boolean() },
  returns: v.null(),
  handler: (ctx, { preferServer }) => runMutationHandler(ctx, Effect.gen(function* () {
    const account = yield* findAccount(yield* currentUserId);
    if (!account?.tokens) return yield* new ClientError({ code: "BOAT_NOT_CONNECTED", message: "Connect your Boat account first." });
    const updatedAt = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(account._id, { preferServer: preferServer || undefined, updatedAt }));
    return null;
  })),
});

const revokeQuietly = (refreshToken: string) =>
  BoatOAuth.use((oauth) => oauth.revoke(refreshToken)).pipe(
    Effect.catch((error) => Effect.logWarning("Could not revoke the Boat connection", error)),
  );

const missingScopes = (scope: string) => {
  const granted = new Set(scope.split(" "));
  return BOAT_REQUIRED_SCOPES.filter((required) => !granted.has(required));
};

const connectAccount = Effect.fn("BoatAccounts.connect")(function* (
  authorId: string,
  args: { code: string; codeVerifier: string; redirectUri: string },
) {
  const codeHash = yield* sha256Hex(new TextEncoder().encode(args.code));
  if (!(yield* runMutation(internal.boatAccounts.claimConnectCodeInternal, { codeHash }))) {
    yield* Effect.logInfo("Ignored a Boat sign-in callback that was already used");
    return yield* new ClientError({ code: "BOAT_CONNECT_USED", message: "This Boat sign-in was already used. Check Settings to see whether Boat is connected." });
  }
  const oauth = yield* BoatOAuth;
  const tokens = yield* oauth.exchangeCode(args);
  const missing = missingScopes(tokens.scope);
  if (missing.length > 0) {
    yield* Effect.logWarning("Boat granted fewer permissions than Autopr needs").pipe(Effect.annotateLogs({ missing: missing.join(" ") }));
    yield* revokeQuietly(tokens.refreshToken);
    return yield* new ClientError({
      code: "BOAT_SCOPES_MISSING",
      message: `Autopr needs every Boat permission it asks for. Connect again and allow: ${missing.join(", ")}.`,
    });
  }
  const profile = yield* oauth.profile(tokens.accessToken).pipe(
    Effect.tapError((error) => Effect.logWarning("Could not load the Boat profile", error)),
    Effect.option,
  );
  const replaced = yield* runMutation(internal.boatAccounts.saveConnectionInternal, {
    authorId,
    tokens,
    ...Option.getOrElse(profile, () => ({})),
  });
  if (replaced) yield* revokeQuietly(replaced);
  yield* Effect.logInfo("Connected a Boat account").pipe(Effect.annotateLogs({ replaced: Boolean(replaced) }));
  return null;
}, (effect, authorId) => Effect.annotateLogs(effect, { authorId }));

const disconnectAccount = Effect.fn("BoatAccounts.disconnect")(function* (authorId: string) {
  const removed = yield* runMutation(internal.boatAccounts.removeInternal, { authorId });
  if (removed) yield* revokeQuietly(removed);
  yield* Effect.logInfo("Disconnected a Boat account").pipe(Effect.annotateLogs({ hadTokens: Boolean(removed) }));
  return null;
}, (effect, authorId) => Effect.annotateLogs(effect, { authorId }));

const agentAccessToken = Effect.fn("BoatAccounts.accessTokenFromAgent")(function* (args: {
  threadId: string;
  persistenceToken: string;
  assistantMessageId: string;
}) {
  const authorId = yield* runQuery(internal.boatAccounts.agentAuthorInternal, {
    threadId: args.threadId,
    assistantMessageId: args.assistantMessageId,
    tokenHash: yield* hashAgentPersistenceToken(args.persistenceToken),
  });
  return Option.getOrNull(yield* freshBoatToken(authorId));
}, (effect, args) => Effect.annotateLogs(effect, { threadId: args.threadId }));

export const authorizationUrl = action({
  args: { redirectUri: v.string(), state: v.string(), codeChallenge: v.string() },
  returns: v.string(),
  handler: (ctx, args): Promise<string> => runDefaultAction(ctx, Effect.gen(function* () {
    yield* currentUserId;
    return yield* BoatOAuth.use((oauth) => oauth.authorizationUrl(args));
  }).pipe(reportBoat)),
});

export const connect = action({
  args: { code: v.string(), codeVerifier: v.string(), redirectUri: v.string() },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, currentUserId.pipe(
    Effect.flatMap((authorId) => connectAccount(authorId, args)),
    reportBoat,
  )),
});

export const disconnect = action({
  args: {},
  returns: v.null(),
  handler: (ctx): Promise<null> => runDefaultAction(ctx, currentUserId.pipe(Effect.flatMap(disconnectAccount), reportBoat)),
});

export const accessToken = action({
  args: {},
  returns: accessTokenValidator,
  handler: (ctx): Promise<BoatAccessToken | null> => runDefaultAction(ctx, currentUserId.pipe(
    Effect.flatMap(freshBoatToken),
    Effect.map(Option.getOrNull),
    reportBoat,
  )),
});

export const accessTokenFromAgent = action({
  args: {
    threadId: v.string(),
    persistenceToken: v.string(),
    assistantMessageId: v.string(),
  },
  returns: accessTokenValidator,
  handler: (ctx, args): Promise<BoatAccessToken | null> => runDefaultAction(ctx, agentAccessToken(args).pipe(reportBoat)),
});

export const agentAuthorInternal = internalQuery({
  args: { threadId: v.string(), tokenHash: v.string(), assistantMessageId: v.string() },
  returns: v.string(),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.map(requireAgentPersistenceGrant(args), ({ thread }) => thread.authorId)),
});

export const saveConnectionInternal = internalMutation({
  args: {
    authorId: v.string(),
    tokens: tokensValidator,
    login: v.optional(v.string()),
    email: v.optional(v.string()),
  },
  returns: v.union(v.string(), v.null()),
  handler: (ctx, { authorId, tokens, login, email }) => runMutationHandler(ctx, Effect.gen(function* () {
    const existing = yield* findAccount(authorId);
    const now = yield* Clock.currentTimeMillis;
    const fields = { tokens, login, email, refreshLease: undefined, preferServer: undefined, connectedAt: now, updatedAt: now };
    if (!existing) {
      yield* dbWrite((db) => db.insert("boatAccounts", { authorId, ...fields }));
      return null;
    }
    yield* dbWrite((db) => db.patch(existing._id, fields));
    const replaced = existing.tokens?.refreshToken;
    return replaced && replaced !== tokens.refreshToken ? replaced : null;
  })),
});

const CONNECT_CODE_RETENTION_MS = 60 * 60_000;

export const claimConnectCodeInternal = internalMutation({
  args: { codeHash: v.string() },
  returns: v.boolean(),
  handler: (ctx, { codeHash }) => runMutationHandler(ctx, Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const expired = yield* dbRead((db) => db.query("boatConnectCodes")
      .withIndex("by_claimed_at", (q) => q.lt("claimedAt", now - CONNECT_CODE_RETENTION_MS))
      .take(20));
    yield* Effect.forEach(expired, (claim) => dbWrite((db) => db.delete(claim._id)), { discard: true });
    const claimed = yield* dbRead((db) => db.query("boatConnectCodes").withIndex("by_code_hash", (q) => q.eq("codeHash", codeHash)).unique());
    if (claimed) return false;
    yield* dbWrite((db) => db.insert("boatConnectCodes", { codeHash, claimedAt: now }));
    return true;
  })),
});

export const removeInternal = internalMutation({
  args: { authorId: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: (ctx, { authorId }) => runMutationHandler(ctx, Effect.gen(function* () {
    const existing = yield* findAccount(authorId);
    if (!existing) return null;
    yield* dbWrite((db) => db.delete(existing._id));
    return existing.tokens?.refreshToken ?? null;
  })),
});

export const claimRefreshInternal = internalMutation({
  args: { authorId: v.string(), leaseId: v.string() },
  returns: v.union(
    v.object({ status: v.literal("never") }),
    v.object({ status: v.literal("disconnected") }),
    v.object({ status: v.literal("busy") }),
    v.object({ status: v.literal("fresh"), accessToken: v.string(), expiresAt: v.number(), preferServer: v.boolean() }),
    v.object({ status: v.literal("claimed"), refreshToken: v.string(), preferServer: v.boolean() }),
  ),
  handler: (ctx, { authorId, leaseId }) => runMutationHandler(ctx, Effect.gen(function* () {
    const account = yield* findAccount(authorId);
    if (!account) return { status: "never" as const };
    const tokens = account.tokens;
    if (!tokens) return { status: "disconnected" as const };
    const now = yield* Clock.currentTimeMillis;
    const preferServer = account.preferServer === true;
    if (tokens.expiresAt - now > BOAT_REFRESH_MARGIN_MS) {
      return { status: "fresh" as const, accessToken: tokens.accessToken, expiresAt: tokens.expiresAt, preferServer };
    }
    const lease = account.refreshLease;
    if (lease && lease.id !== leaseId && lease.expiresAt > now) return { status: "busy" as const };
    yield* dbWrite((db) => db.patch(account._id, { refreshLease: { id: leaseId, expiresAt: now + BOAT_REFRESH_LEASE_MS } }));
    return { status: "claimed" as const, refreshToken: tokens.refreshToken, preferServer };
  })),
});

export const saveRefreshedInternal = internalMutation({
  args: { authorId: v.string(), refreshToken: v.string(), tokens: tokensValidator },
  returns: v.null(),
  handler: (ctx, { authorId, refreshToken, tokens }) => runMutationHandler(ctx, Effect.gen(function* () {
    const account = yield* findWithRefreshToken(authorId, refreshToken);
    const updatedAt = yield* Clock.currentTimeMillis;
    if (account) yield* dbWrite((db) => db.patch(account._id, { tokens, refreshLease: undefined, updatedAt }));
    return null;
  })),
});

export const forgetRevokedInternal = internalMutation({
  args: { authorId: v.string(), refreshToken: v.string() },
  returns: v.null(),
  handler: (ctx, { authorId, refreshToken }) => runMutationHandler(ctx, Effect.gen(function* () {
    const account = yield* findWithRefreshToken(authorId, refreshToken);
    const updatedAt = yield* Clock.currentTimeMillis;
    if (account) yield* dbWrite((db) => db.patch(account._id, { tokens: undefined, refreshLease: undefined, updatedAt }));
    return null;
  })),
});
