import "@tanstack/react-start/server-only";

import { deriveAccountId, exchangeDeviceAuthorization, pollDeviceCode, requestDeviceCode } from "@opencoredev/loginwithchatgpt-core";
import { Clock, Duration, Effect, Option, Schema } from "effect";

import { ApiError } from "#/lib/api-route-server";
import { chatGPTSession, codexConfig, deviceLoginEnabled, discover, revokeChatGPT, transactionKey, verifyChatGPTIdentity } from "#/lib/chatgpt-server";
import type { DeviceChallenge, PlanWindow } from "#/lib/chatgpt-usage";
import { readHarnessKeys, updateChatGPT } from "#/lib/harness-keys-server";
import type { WorkOSAuth } from "#/lib/workos-session";
import { vaultStore } from "#/lib/workos-vault-store";

const cooldown = vaultStore("chatgpt-device-start", Schema.Boolean);
const challenges = vaultStore("chatgpt-device", Schema.Struct({
  id: Schema.String,
  deviceAuthId: Schema.String,
  userCode: Schema.String,
  interval: Schema.Number,
  nextPollAt: Schema.Number,
  expiresAt: Schema.Number,
  previous: Schema.optionalKey(Schema.String),
}));

export const DeviceAction = Schema.Union([
  Schema.Struct({ action: Schema.Literal("start") }),
  Schema.Struct({ action: Schema.Literals(["poll", "cancel"]), id: Schema.NonEmptyString }),
]);

class PollPending extends Schema.TaggedError<PollPending>()("PollPending", {}) {}

const expired = () => new ApiError({ status: 410, code: "CODE_EXPIRED", message: "This sign-in expired. Request a new code." });

export const deviceSignIn = Effect.fn("deviceSignIn")(function* (auth: WorkOSAuth, input: typeof DeviceAction.Type) {
  if (!auth.sessionId || !deviceLoginEnabled()) return yield* expired();
  if (!auth.user.emailVerified) return yield* new ApiError({ status: 403, code: "VERIFY_EMAIL", message: "Verify your Autopr email before connecting ChatGPT." });
  const key = transactionKey(auth);
  const config = codexConfig();
  if (input.action === "start") {
    yield* cooldown.update(auth.user.id, (current) => Option.isSome(current)
      ? Effect.fail(new ApiError({ status: 429, code: "TRY_LATER", message: "Wait a few seconds before requesting a new code." }))
      : Effect.succeed({ value: true, ttl: "10 seconds" }));
    const previous = (yield* readHarnessKeys(auth.user.id)).chatgpt?.id;
    const now = yield* Clock.currentTimeMillis;
    const { deviceAuthId, userCode, verificationUrl, interval, expiresAt } = yield* Effect.tryPromise({
      try: () => requestDeviceCode(config, () => now),
      catch: () => new ApiError({ status: 502, code: "DEVICE_UNAVAILABLE", message: "Could not get a sign-in code from OpenAI. Try again." }),
    });
    const id = crypto.randomUUID();
    yield* challenges.set(key, {
      id, deviceAuthId, userCode, interval, expiresAt, nextPollAt: now + interval * 1000, ...(previous ? { previous } : {}),
    }, Duration.millis(expiresAt - now));
    return { id, userCode, verificationUrl, interval, expiresAt } satisfies DeviceChallenge;
  }
  if (input.action === "cancel") {
    yield* challenges.removeIf(key, (attempt) => attempt.id === input.id);
    return { connected: false };
  }
  const attempt = yield* challenges.update(key, (current) => Effect.gen(function* () {
    const entry = Option.getOrUndefined(current);
    const now = yield* Clock.currentTimeMillis;
    if (entry?.id !== input.id || now >= entry.expiresAt) return yield* expired();
    if (now < entry.nextPollAt) return yield* new PollPending();
    return { value: { ...entry, nextPollAt: now + entry.interval * 1000 }, ttl: Duration.millis(entry.expiresAt - now) };
  })).pipe(Effect.catchTag("PollPending", () => Effect.succeed(undefined)));
  if (!attempt) return { connected: false };
  const poll = yield* Effect.tryPromise({
    try: () => pollDeviceCode(config, attempt),
    catch: () => new ApiError({ status: 502, code: "POLL_FAILED", message: "Could not verify approval with OpenAI. Request a new code." }),
  });
  if (poll.status === "pending") return { connected: false };
  const tokens = yield* Effect.tryPromise({ try: () => exchangeDeviceAuthorization(config, poll), catch: expired });
  const { refreshToken } = tokens;
  if (!refreshToken) return yield* expired();
  yield* Effect.gen(function* () {
    if (!tokens.idToken || !tokens.accountId || !tokens.expiresAt) return yield* expired();
    const { jwks_uri } = yield* discover;
    const { sub: subject, email, emailVerified } = yield* verifyChatGPTIdentity(tokens.idToken, jwks_uri, config.clientId);
    if (deriveAccountId(tokens.idToken) !== tokens.accountId) return yield* expired();
    if (!(yield* challenges.removeIf(key, (entry) => entry.id === attempt.id))) return yield* expired();
    if (emailVerified !== true || typeof email !== "string" || email.trim().toLowerCase() !== auth.user.email.trim().toLowerCase()) {
      return yield* new ApiError({ status: 403, code: "ACCOUNT_MISMATCH", message: "Use the same verified email for ChatGPT and Autopr." });
    }
    const session = {
      id: crypto.randomUUID(), subject, clientId: config.clientId, codexAccountId: tokens.accountId,
      accessToken: tokens.accessToken, refreshToken, expiresAt: tokens.expiresAt,
    };
    yield* updateChatGPT(auth.user.id, (current) => {
      if (current?.id !== attempt.previous) return Effect.fail(expired());
      if (current && (current.subject !== subject || current.codexAccountId !== session.codexAccountId)) {
        return Effect.fail(new ApiError({ status: 409, code: "ACCOUNT_CHANGED", message: "Disconnect ChatGPT before linking another account." }));
      }
      return Effect.succeed(session);
    });
  }).pipe(Effect.tapError(() => revokeChatGPT(config.clientId, refreshToken)));
  return { connected: true };
});

const Window = Schema.NullOr(Schema.Struct({
  used_percent: Schema.Finite,
  limit_window_seconds: Schema.Finite,
  reset_at: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
}));
const Usage = Schema.Struct({
  rate_limit: Schema.Struct({
    primary_window: Schema.optionalKey(Window),
    secondary_window: Schema.optionalKey(Window),
  }),
});

export const codexUsage = Effect.fn("codexUsage")(function* (userId: string) {
  const current = (yield* readHarnessKeys(userId)).chatgpt;
  const accountId = current?.codexAccountId;
  if (!accountId) return [];
  const { accessToken } = yield* chatGPTSession(userId, current.id, "usage");
  const response = yield* Effect.tryPromise(async () => {
    const result = await fetch("https://chatgpt.com/backend-api/wham/usage", {
      headers: { Authorization: `Bearer ${accessToken}`, "ChatGPT-Account-Id": accountId },
      redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (!result.ok) throw new Error();
    return Schema.decodeUnknownSync(Usage)(await result.json());
  });
  const { primary_window, secondary_window } = response.rate_limit;
  const windows: PlanWindow[] = [];
  for (const window of [primary_window, secondary_window]) {
    if (!window) continue;
    const seconds = window.limit_window_seconds;
    if (seconds !== 18000 && seconds !== 604800) continue;
    windows.push({
      label: seconds === 18000 ? "5h" : "7d",
      remaining: Math.max(0, Math.min(100, 100 - window.used_percent)),
      resetAt: window.reset_at ? window.reset_at * 1000 : null,
    });
  }
  return windows.sort((a, b) => a.label.localeCompare(b.label));
});
