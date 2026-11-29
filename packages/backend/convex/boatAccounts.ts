import { ConvexError, v } from "convex/values";
import { Effect, Option } from "effect";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { currentUserId, runMutation, runQuery } from "./lib/action";
import { hashAgentPersistenceToken, requireAgentPersistenceGrant, sha256Hex } from "./lib/agentPersistence";
import { requireUserId } from "./lib/auth";
import { BOAT_REFRESH_LEASE_MS, BOAT_REFRESH_MARGIN_MS, type BoatAccessToken, freshBoatToken } from "./lib/boatAccount";
import { BOAT_REQUIRED_SCOPES, BoatOAuth } from "./lib/boatOAuth";
import { ClientError, reportAs } from "./lib/errors";
import { runDefaultAction } from "./lib/runtime";

const tokensValidator = v.object({
  accessToken: v.string(),
  refreshToken: v.string(),
  expiresAt: v.number(),
  scope: v.string(),
});

const accessTokenValidator = v.union(v.null(), v.object({ accessToken: v.string(), expiresAt: v.number(), preferServer: v.boolean() }));

const findAccount = (ctx: Pick<QueryCtx, "db">, authorId: string) =>
  ctx.db.query("boatAccounts").withIndex("by_author", (q) => q.eq("authorId", authorId)).unique();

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
  handler: async (ctx) => {
    const account = await findAccount(ctx, await requireUserId(ctx));
    const serverAvailable = Boolean(process.env.BOAT_API_KEY);
    if (!account?.tokens) return { connected: false as const, revoked: Boolean(account), serverAvailable };
    return {
      connected: true as const,
      serverAvailable,
      preferServer: serverAvailable && account.preferServer === true,
      login: account.login,
      email: account.email,
      scope: account.tokens.scope,
      connectedAt: account.connectedAt,
    };
  },
});

export const setPreferServer = mutation({
  args: { preferServer: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { preferServer }) => {
    const account = await findAccount(ctx, await requireUserId(ctx));
    if (!account?.tokens) throw new ConvexError({ code: "BOAT_NOT_CONNECTED", message: "Connect your Boat account first." });
    await ctx.db.patch(account._id, { preferServer: preferServer || undefined, updatedAt: Date.now() });
    return null;
  },
});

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
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const codeHash = yield* Effect.promise(() => sha256Hex(new TextEncoder().encode(args.code)));
    if (!(yield* runMutation(internal.boatAccounts.claimConnectCodeInternal, { codeHash }))) {
      return yield* new ClientError({ code: "BOAT_CONNECT_USED", message: "This Boat sign-in was already used. Check Settings to see whether Boat is connected." });
    }
    const oauth = yield* BoatOAuth;
    const tokens = yield* oauth.exchangeCode(args);
    const granted = new Set(tokens.scope.split(" "));
    const missing = BOAT_REQUIRED_SCOPES.filter((scope) => !granted.has(scope));
    if (missing.length > 0) {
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
    return null;
  }).pipe(reportBoat)),
});

export const disconnect = action({
  args: {},
  returns: v.null(),
  handler: (ctx): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const removed = yield* runMutation(internal.boatAccounts.removeInternal, { authorId });
    if (removed) yield* revokeQuietly(removed);
    return null;
  }).pipe(reportBoat)),
});

const revokeQuietly = (refreshToken: string) =>
  BoatOAuth.use((oauth) => oauth.revoke(refreshToken)).pipe(
    Effect.catch((error) => Effect.logWarning("Could not revoke the Boat connection", error)),
  );

const tokenOrNull = (token: Option.Option<BoatAccessToken>) => Option.getOrNull(token);

export const accessToken = action({
  args: {},
  returns: accessTokenValidator,
  handler: (ctx): Promise<BoatAccessToken | null> => runDefaultAction(ctx, Effect.gen(function* () {
    return tokenOrNull(yield* freshBoatToken(yield* currentUserId));
  }).pipe(reportBoat)),
});

export const accessTokenFromAgent = action({
  args: {
    threadId: v.string(),
    persistenceToken: v.string(),
    assistantMessageId: v.string(),
  },
  returns: accessTokenValidator,
  handler: (ctx, args): Promise<BoatAccessToken | null> => runDefaultAction(ctx, Effect.gen(function* () {
    const authorId = yield* runQuery(internal.boatAccounts.agentAuthorInternal, {
      threadId: args.threadId,
      assistantMessageId: args.assistantMessageId,
      tokenHash: yield* Effect.promise(() => hashAgentPersistenceToken(args.persistenceToken)),
    });
    return tokenOrNull(yield* freshBoatToken(authorId));
  }).pipe(reportBoat)),
});

export const agentAuthorInternal = internalQuery({
  args: { threadId: v.string(), tokenHash: v.string(), assistantMessageId: v.string() },
  returns: v.string(),
  handler: async (ctx, args) => {
    const { thread } = await requireAgentPersistenceGrant(ctx, args);
    return thread.authorId;
  },
});

export const saveConnectionInternal = internalMutation({
  args: {
    authorId: v.string(),
    tokens: tokensValidator,
    login: v.optional(v.string()),
    email: v.optional(v.string()),
  },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { authorId, tokens, login, email }) => {
    const existing = await findAccount(ctx, authorId);
    const now = Date.now();
    const fields = { tokens, login, email, refreshLease: undefined, preferServer: undefined, connectedAt: now, updatedAt: now };
    if (existing) {
      const replaced = existing.tokens?.refreshToken;
      await ctx.db.patch(existing._id, fields);
      return replaced && replaced !== tokens.refreshToken ? replaced : null;
    }
    await ctx.db.insert("boatAccounts", { authorId, ...fields });
    return null;
  },
});

const CONNECT_CODE_RETENTION_MS = 60 * 60_000;

export const claimConnectCodeInternal = internalMutation({
  args: { codeHash: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { codeHash }) => {
    const now = Date.now();
    const expired = await ctx.db.query("boatConnectCodes")
      .withIndex("by_claimed_at", (q) => q.lt("claimedAt", now - CONNECT_CODE_RETENTION_MS))
      .take(20);
    await Promise.all(expired.map((claim) => ctx.db.delete(claim._id)));
    const claimed = await ctx.db.query("boatConnectCodes").withIndex("by_code_hash", (q) => q.eq("codeHash", codeHash)).unique();
    if (claimed) return false;
    await ctx.db.insert("boatConnectCodes", { codeHash, claimedAt: now });
    return true;
  },
});

export const removeInternal = internalMutation({
  args: { authorId: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { authorId }) => {
    const existing = await findAccount(ctx, authorId);
    if (!existing) return null;
    await ctx.db.delete(existing._id);
    return existing.tokens?.refreshToken ?? null;
  },
});

type RefreshClaim =
  | { status: "never" }
  | { status: "disconnected" }
  | { status: "busy" }
  | { status: "fresh"; accessToken: string; expiresAt: number; preferServer: boolean }
  | { status: "claimed"; refreshToken: string; preferServer: boolean };

export const claimRefreshInternal = internalMutation({
  args: { authorId: v.string(), leaseId: v.string() },
  returns: v.union(
    v.object({ status: v.literal("never") }),
    v.object({ status: v.literal("disconnected") }),
    v.object({ status: v.literal("busy") }),
    v.object({ status: v.literal("fresh"), accessToken: v.string(), expiresAt: v.number(), preferServer: v.boolean() }),
    v.object({ status: v.literal("claimed"), refreshToken: v.string(), preferServer: v.boolean() }),
  ),
  handler: async (ctx, { authorId, leaseId }): Promise<RefreshClaim> => {
    const account = await findAccount(ctx, authorId);
    if (!account) return { status: "never" };
    const tokens = account.tokens;
    if (!tokens) return { status: "disconnected" };
    const now = Date.now();
    const preferServer = account.preferServer === true;
    if (tokens.expiresAt - now > BOAT_REFRESH_MARGIN_MS) {
      return { status: "fresh", accessToken: tokens.accessToken, expiresAt: tokens.expiresAt, preferServer };
    }
    if (account.refreshLease && account.refreshLease.id !== leaseId && account.refreshLease.expiresAt > now) {
      return { status: "busy" };
    }
    await ctx.db.patch(account._id, { refreshLease: { id: leaseId, expiresAt: now + BOAT_REFRESH_LEASE_MS } });
    return { status: "claimed", refreshToken: tokens.refreshToken, preferServer };
  },
});

const withRefreshToken = async (ctx: Pick<QueryCtx, "db">, authorId: string, refreshToken: string): Promise<Doc<"boatAccounts"> | null> => {
  const account = await findAccount(ctx, authorId);
  return account?.tokens?.refreshToken === refreshToken ? account : null;
};

export const saveRefreshedInternal = internalMutation({
  args: { authorId: v.string(), refreshToken: v.string(), tokens: tokensValidator },
  returns: v.null(),
  handler: async (ctx, { authorId, refreshToken, tokens }) => {
    const account = await withRefreshToken(ctx, authorId, refreshToken);
    if (account) await ctx.db.patch(account._id, { tokens, refreshLease: undefined, updatedAt: Date.now() });
    return null;
  },
});

export const forgetRevokedInternal = internalMutation({
  args: { authorId: v.string(), refreshToken: v.string() },
  returns: v.null(),
  handler: async (ctx, { authorId, refreshToken }) => {
    const account = await withRefreshToken(ctx, authorId, refreshToken);
    if (account) await ctx.db.patch(account._id, { tokens: undefined, refreshLease: undefined, updatedAt: Date.now() });
    return null;
  },
});
