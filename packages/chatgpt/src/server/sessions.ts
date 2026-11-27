import { Clock, Context, Duration, Effect, Fiber, FiberMap, Layer, Option, Schema, Semaphore } from "effect";
import type { ChatGPTAuthError, ChatGPTStoreError } from "../core/errors.ts";
import { parseUser } from "../core/jwt.ts";
import { ChatGPTOAuth } from "../core/oauth.ts";
import { type KeyValueStore, makeMemoryStore, type Store, storeFromKeyValueStore } from "../core/store.ts";
import { ChatGPTTokens } from "../core/tokens.ts";
import { ChatGPTUser, DeviceCode, LoginStatus } from "../core/types.ts";
import { SessionCipher } from "./cipher.ts";

export const SESSION_TTL = Duration.days(30);
const PENDING_SESSION_TTL = Duration.minutes(30);

const DeviceState = Schema.Struct({ ...DeviceCode.fields, lastPolledAt: Schema.Number });
type DeviceState = typeof DeviceState.Type;

export const StoredSession = Schema.Struct({
  status: LoginStatus,
  device: Schema.optional(DeviceState),
  tokensCipher: Schema.optional(Schema.String),
  user: Schema.optional(ChatGPTUser),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type StoredSession = typeof StoredSession.Type;

export interface SessionData {
  readonly status: LoginStatus;
  readonly device?: DeviceState | undefined;
  readonly tokens?: ChatGPTTokens | undefined;
  readonly user?: ChatGPTUser | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export class SessionStore extends Context.Service<SessionStore, Store<StoredSession>>()(
  "@autopr/chatgpt/server/sessions/SessionStore",
) {
  static readonly layerMemory: Layer.Layer<SessionStore> = Layer.effect(SessionStore, makeMemoryStore<StoredSession>());

  static readonly layerKeyValue = (store: KeyValueStore<StoredSession>): Layer.Layer<SessionStore> =>
    Layer.succeed(SessionStore, storeFromKeyValueStore(StoredSession, store));
}

const TokensJson = Schema.fromJsonString(ChatGPTTokens);

export class ChatGPTSessions extends Context.Service<
  ChatGPTSessions,
  {
    readonly load: (sessionId: string) => Effect.Effect<Option.Option<SessionData>, ChatGPTStoreError>;
    readonly save: (sessionId: string, data: SessionData) => Effect.Effect<void, ChatGPTStoreError>;
    readonly delete: (sessionId: string) => Effect.Effect<void, ChatGPTStoreError>;
    readonly startDeviceLogin: (sessionId: string) => Effect.Effect<DeviceCode, ChatGPTAuthError | ChatGPTStoreError>;
    readonly advance: (sessionId: string) => Effect.Effect<SessionData, ChatGPTAuthError | ChatGPTStoreError>;
    readonly freshTokens: (
      sessionId: string,
    ) => Effect.Effect<Option.Option<ChatGPTTokens>, ChatGPTAuthError | ChatGPTStoreError>;
  }
>()("@autopr/chatgpt/server/sessions/ChatGPTSessions") {
  static readonly layer: Layer.Layer<ChatGPTSessions, never, SessionStore | SessionCipher | ChatGPTOAuth> = Layer.effect(
    ChatGPTSessions,
    Effect.gen(function* () {
      const store = yield* SessionStore;
      const cipher = yield* SessionCipher;
      const oauth = yield* ChatGPTOAuth;

      const decryptTokens = (tokensCipher: string) =>
        Effect.map(cipher.decrypt(tokensCipher), Option.flatMap(Schema.decodeUnknownOption(TokensJson)));

      const load = Effect.fn("ChatGPTSessions.load")(function* (sessionId: string) {
        const stored = yield* store.get(sessionId);
        if (Option.isNone(stored)) return Option.none<SessionData>();
        const { tokensCipher, ...record } = stored.value;
        if (tokensCipher === undefined) return Option.some<SessionData>(record);
        const tokens = yield* decryptTokens(tokensCipher);
        if (Option.isNone(tokens)) {
          yield* store.delete(sessionId);
          return Option.some<SessionData>({
            status: "expired",
            createdAt: record.createdAt,
            updatedAt: yield* Clock.currentTimeMillis,
          });
        }
        return Option.some<SessionData>({ ...record, tokens: tokens.value });
      });

      const save = Effect.fn("ChatGPTSessions.save")(function* (sessionId: string, data: SessionData) {
        const { tokens, ...rest } = data;
        const record: StoredSession = {
          status: rest.status,
          device: rest.device,
          user: rest.user,
          createdAt: rest.createdAt,
          updatedAt: yield* Clock.currentTimeMillis,
        };
        if (tokens) {
          const json = yield* Effect.orDie(Schema.encodeEffect(TokensJson)(tokens));
          yield* store.set(sessionId, { ...record, tokensCipher: yield* cipher.encrypt(json) }, SESSION_TTL);
        } else {
          yield* store.set(sessionId, record, PENDING_SESSION_TTL);
        }
      });

      const loadFreshTokens = Effect.fnUntraced(function* (sessionId: string) {
        const data = yield* load(sessionId);
        if (Option.isNone(data) || !data.value.tokens) return Option.none<ChatGPTTokens>();
        const { tokens, refreshed } = yield* oauth.ensureFresh(data.value.tokens);
        if (refreshed) yield* save(sessionId, { ...data.value, tokens });
        return Option.some(tokens);
      });

      const inflight = yield* FiberMap.make<string, Option.Option<ChatGPTTokens>, ChatGPTAuthError | ChatGPTStoreError>();
      const claim = yield* Semaphore.make(1);

      const freshTokens = Effect.fn("ChatGPTSessions.freshTokens")(function* (sessionId: string) {
        const fiber = yield* claim.withPermits(1)(
          Effect.flatMap(
            FiberMap.get(inflight, sessionId),
            Option.match({
              onSome: Effect.succeed,
              onNone: () => FiberMap.run(inflight, sessionId, loadFreshTokens(sessionId)),
            }),
          ),
        );
        return yield* Fiber.join(fiber);
      });

      const startDeviceLogin = Effect.fn("ChatGPTSessions.startDeviceLogin")(function* (sessionId: string) {
        const existing = Option.getOrUndefined(yield* load(sessionId));
        const now = yield* Clock.currentTimeMillis;
        if (existing?.device && existing.device.expiresAt > now) {
          const { lastPolledAt: _, ...device } = existing.device;
          return device;
        }

        const device = yield* oauth.requestDeviceCode;
        yield* save(sessionId, {
          status: "pending",
          tokens: existing?.tokens,
          user: existing?.user,
          device: { ...device, lastPolledAt: 0 },
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        });
        return device;
      });

      const advance = Effect.fn("ChatGPTSessions.advance")(function* (sessionId: string) {
        const loaded = yield* load(sessionId);
        const now = yield* Clock.currentTimeMillis;
        if (Option.isNone(loaded)) return emptySession(now);
        const data = loaded.value;

        if (data.tokens) {
          const fresh = yield* freshTokens(sessionId).pipe(
            Effect.catchReason("ChatGPTAuthError", "RefreshTokenInvalid", () =>
              Effect.as(store.delete(sessionId), Option.none<ChatGPTTokens>()),
            ),
          );
          if (Option.isNone(fresh)) return { ...emptySession(now), status: "expired" } satisfies SessionData;
          const next: SessionData = {
            ...data,
            tokens: fresh.value,
            status: "authenticated",
            user: data.user ?? parseUser(fresh.value.idToken),
          };
          yield* save(sessionId, next);
          return next;
        }

        const device = data.device;
        if (!device) return data;
        if (now >= device.expiresAt) {
          const next: SessionData = { ...data, status: "expired", device: undefined };
          yield* save(sessionId, next);
          return next;
        }
        if (now - device.lastPolledAt < device.interval * 1000) return data;

        const polled: SessionData = { ...data, device: { ...device, lastPolledAt: now } };
        const result = yield* oauth.pollDeviceCode(device);
        let next = polled;
        if (result.status === "authorized") {
          const tokens = yield* oauth.exchangeDeviceAuthorization(result);
          next = { ...polled, tokens, user: parseUser(tokens.idToken), status: "authenticated", device: undefined };
        }
        yield* save(sessionId, next);
        return next;
      });

      return ChatGPTSessions.of({
        load,
        save,
        delete: (sessionId) => store.delete(sessionId),
        startDeviceLogin,
        advance,
        freshTokens,
      });
    }),
  );
}

function emptySession(now: number): SessionData {
  return { status: "unauthenticated", createdAt: now, updatedAt: now };
}
