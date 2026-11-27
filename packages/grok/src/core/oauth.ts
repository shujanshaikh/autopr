import { Context, DateTime, Duration, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const GROK_OAUTH_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const GROK_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const GROK_DEVICE_AUTHORIZATION_URL = "https://auth.x.ai/oauth2/device/code";
const GROK_MODELS_URL = "https://api.x.ai/v1/models";
const GROK_OAUTH_SCOPE = "openid profile email offline_access grok-cli:access api:access";
const GROK_DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const GROK_USER_AGENT = "autopr/0.0.0";

/** How long before expiry a Grok access token counts as expired. */
export const GROK_TOKEN_REFRESH_SKEW = Duration.minutes(2);

// Errors

/** The user has not approved the device code yet; poll again after the interval. */
export class AuthorizationPending extends Schema.TaggedError<AuthorizationPending>()("AuthorizationPending", {}) {
  override get message() {
    return "Grok authorization is still pending.";
  }
}

/** Poll again, but wait five seconds longer between polls from now on (RFC 8628). */
export class SlowDown extends Schema.TaggedError<SlowDown>()("SlowDown", {}) {
  override get message() {
    return "xAI asked to poll Grok authorization less often.";
  }
}

export class AccessDenied extends Schema.TaggedError<AccessDenied>()("AccessDenied", {}) {
  override get message() {
    return "Grok authorization was denied.";
  }
}

export class DeviceCodeExpired extends Schema.TaggedError<DeviceCodeExpired>()("DeviceCodeExpired", {}) {
  override get message() {
    return "The Grok device code expired.";
  }
}

/** xAI answered with a non-2xx status that is not a device-flow state. */
export class ErrorResponse extends Schema.TaggedError<ErrorResponse>()("ErrorResponse", {
  status: Schema.Int,
  code: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    const detail = this.description ?? this.code;
    return `failed (${this.status})${detail ? `: ${detail}` : ""}`;
  }
}

/** xAI answered 2xx with a body that does not hold what the endpoint promises. Carries no cause: the body may hold credentials. */
export class InvalidResponse extends Schema.TaggedError<InvalidResponse>()("InvalidResponse", {}) {
  override get message() {
    return "returned an unexpected response";
  }
}

/** The request never got an HTTP response. */
export class TransportError extends Schema.TaggedError<TransportError>()("TransportError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "could not reach xAI";
  }
}

/** Every xAI OAuth failure. Recover per case with `Effect.catchReason(s)("GrokOAuthError", ...)`. */
export class GrokOAuthError extends Schema.TaggedError<GrokOAuthError>()("GrokOAuthError", {
  /** What was attempted, e.g. "xAI token refresh". */
  operation: Schema.String,
  reason: Schema.Union([
    AuthorizationPending,
    SlowDown,
    AccessDenied,
    DeviceCodeExpired,
    ErrorResponse,
    InvalidResponse,
    TransportError,
  ]),
}) {
  override get message() {
    switch (this.reason._tag) {
      case "ErrorResponse":
      case "InvalidResponse":
      case "TransportError":
        return `${this.operation} ${this.reason.message}`;
      default:
        return this.reason.message;
    }
  }

  /**
   * The status a web API answers with for this failure.
   * @deprecated Kept for web's `ApiError` mapping; map `reason` with `Effect.catchReasons` instead.
   */
  get status(): number {
    switch (this.reason._tag) {
      case "ErrorResponse": return this.reason.status;
      case "InvalidResponse":
      case "TransportError": return 502;
      default: return 400;
    }
  }
}

// Domain

/** A SuperGrok subscription session. The JSON-encoded form is what callers store. */
export class GrokTokens extends Schema.Class<GrokTokens>("@autopr/grok/GrokTokens")({
  accessToken: Schema.RedactedFromValue(Schema.String),
  refreshToken: Schema.RedactedFromValue(Schema.String),
  expiresAt: Schema.DateTimeUtcFromMillis,
  idToken: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
  scope: Schema.optionalKey(Schema.String),
  tokenType: Schema.optionalKey(Schema.String),
}) {
  /** Whether the access token expires within the refresh skew of `now`, by `expiresAt` or its JWT `exp`. */
  needsRefresh(now: DateTime.Utc) {
    const deadline = DateTime.toEpochMillis(DateTime.addDuration(now, GROK_TOKEN_REFRESH_SKEW));
    const jwtExp = jwtClaims(Redacted.value(this.accessToken))?.exp;
    return DateTime.toEpochMillis(this.expiresAt) <= deadline
      || (jwtExp !== undefined && jwtExp * 1000 <= deadline);
  }

  /** Who the session belongs to, read from the ID token (or the access token when there is none). */
  get identity(): GrokIdentity {
    return decodeGrokIdentity(Redacted.value(this.idToken ?? this.accessToken));
  }
}

/** A device authorization the user approves at `verificationUriComplete ?? verificationUri`. */
export class GrokDeviceCode extends Schema.Class<GrokDeviceCode>("@autopr/grok/GrokDeviceCode")({
  deviceCode: Schema.RedactedFromValue(Schema.String),
  userCode: Schema.String,
  verificationUri: Schema.String,
  verificationUriComplete: Schema.optionalKey(Schema.String),
  expiresIn: Schema.Duration,
  interval: Schema.Duration,
}) {}

export const GrokIdentity = Schema.Struct({
  email: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  subject: Schema.optionalKey(Schema.String),
});
export type GrokIdentity = typeof GrokIdentity.Type;

// Wire formats. xAI fields are best effort: an optional value that does not decode reads as absent.

const lenient = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(schema).pipe(Schema.catchDecoding(() => Effect.succeedNone));

/** A non-blank string, trimmed. */
const Text = Schema.Trim.check(Schema.isNonEmpty());
/** A positive number of seconds, sent as a number or a numeric string. */
const Seconds = Schema.Union([Schema.Finite, Schema.FiniteFromString]).check(Schema.isGreaterThan(0));

const ErrorBody = Schema.Struct({ error: lenient(Text), error_description: lenient(Text), message: lenient(Text) });
const DeviceCodeBody = Schema.Struct({
  device_code: Text,
  user_code: Text,
  verification_uri: Text,
  verification_uri_complete: lenient(Text),
  expires_in: lenient(Seconds),
  interval: lenient(Seconds),
});
const TokenBody = Schema.Struct({
  access_token: Text,
  refresh_token: lenient(Text),
  expires_in: lenient(Seconds),
  id_token: lenient(Text),
  scope: lenient(Text),
  token_type: lenient(Text),
});
const ModelsBody = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: lenient(Text) }).pipe(
    Schema.catchDecoding(() => Effect.succeedSome({})),
  )),
});
const JwtPayload = Schema.StringFromBase64Url.pipe(Schema.decodeTo(Schema.fromJsonString(Schema.Struct({
  exp: lenient(Schema.Finite),
  email: lenient(Text),
  name: lenient(Text),
  sub: lenient(Text),
}))));

/** The claims of a JWT, or undefined when the token is not one. */
function jwtClaims(token: string | undefined) {
  const payload = token?.split(".")[1];
  return payload ? Option.getOrUndefined(Schema.decodeUnknownOption(JwtPayload)(payload)) : undefined;
}

/** The identity claims of a JWT; empty when the token is not one. */
export function decodeGrokIdentity(token: string | undefined): GrokIdentity {
  const claims = jwtClaims(token);
  if (!claims) return {};
  return {
    ...(claims.email !== undefined && { email: claims.email }),
    ...(claims.name !== undefined && { name: claims.name }),
    ...(claims.sub !== undefined && { subject: claims.sub }),
  };
}

/** Whether a JWT expires by `deadlineMs`. Tokens that are not JWTs never do. */
export function jwtExpiresBy(token: string | undefined, deadlineMs: number) {
  const exp = jwtClaims(token)?.exp;
  return exp !== undefined && exp * 1000 <= deadlineMs;
}

/** Models the Grok harness can drive: chat models, without image generation or multi-agent variants. */
function harnessModels(models: ReadonlyArray<string>) {
  return [...new Set(models.filter((model) =>
    model.startsWith("grok-")
    && !model.startsWith("grok-imagine-")
    && !model.includes("multi-agent"),
  ))];
}

/** The xAI OAuth endpoints a SuperGrok subscription signs in with (device flow), refreshes, and lists models through. */
export class GrokOAuth extends Context.Service<GrokOAuth, {
  readonly requestDeviceCode: Effect.Effect<GrokDeviceCode, GrokOAuthError>;
  /** Succeeds once the user approved; pending, slow-down, denial, and expiry fail with their reason. */
  pollDeviceToken(deviceCode: Redacted.Redacted<string>): Effect.Effect<GrokTokens, GrokOAuthError>;
  /** xAI may omit a rotated refresh token; the one sent is then kept. */
  refreshTokens(refreshToken: Redacted.Redacted<string>): Effect.Effect<GrokTokens, GrokOAuthError>;
  /** The harness-compatible models this subscription can use, deduplicated in xAI's order. */
  listModels(accessToken: Redacted.Redacted<string>): Effect.Effect<ReadonlyArray<string>, GrokOAuthError>;
}>()("@autopr/grok/core/GrokOAuth") {
  /** Requires an `HttpClient`; provide `FetchHttpClient.layer` at the edge. */
  static readonly layer = Layer.effect(GrokOAuth, Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest((request) => request.pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeader("User-Agent", GROK_USER_AGENT),
      )),
    );

    /** Sends `request` and decodes a 2xx body with `schema`; anything else becomes a `GrokOAuthError` for `operation`. */
    const send = <S extends Schema.Decoder<unknown>>(operation: string, request: HttpClientRequest.HttpClientRequest, schema: S) =>
      client.execute(request).pipe(
        Effect.catchTag("HttpClientError", (cause) => Effect.fail(new TransportError({ cause }))),
        Effect.flatMap(HttpClientResponse.matchStatus({
          "2xx": (response) => HttpClientResponse.schemaBodyJson(schema)(response).pipe(
            Effect.mapError(() => new InvalidResponse()),
          ),
          orElse: rejection,
        })),
        Effect.mapError((reason) => new GrokOAuthError({ operation, reason })),
      );

    const postForm = (url: string, params: Record<string, string>) =>
      HttpClientRequest.post(url).pipe(HttpClientRequest.bodyUrlParams(params));

    const tokens = Effect.fnUntraced(function* (
      operation: string,
      body: typeof TokenBody.Type,
      fallbackRefreshToken?: Redacted.Redacted<string>,
    ) {
      const refreshToken = body.refresh_token === undefined ? fallbackRefreshToken : Redacted.make(body.refresh_token);
      if (!refreshToken) {
        return yield* new GrokOAuthError({ operation, reason: new InvalidResponse() });
      }
      const now = yield* DateTime.now;
      return new GrokTokens({
        accessToken: Redacted.make(body.access_token),
        refreshToken,
        expiresAt: DateTime.add(now, { milliseconds: Math.round((body.expires_in ?? 3600) * 1000) }),
        ...(body.id_token !== undefined && { idToken: Redacted.make(body.id_token) }),
        ...(body.scope !== undefined && { scope: body.scope }),
        ...(body.token_type !== undefined && { tokenType: body.token_type }),
      });
    });

    const requestDeviceCode = send("xAI device authorization", postForm(GROK_DEVICE_AUTHORIZATION_URL, {
      client_id: GROK_OAUTH_CLIENT_ID,
      scope: GROK_OAUTH_SCOPE,
      referrer: "autopr",
    }), DeviceCodeBody).pipe(
      Effect.map((body) => new GrokDeviceCode({
        deviceCode: Redacted.make(body.device_code),
        userCode: body.user_code,
        verificationUri: body.verification_uri,
        ...(body.verification_uri_complete !== undefined && { verificationUriComplete: body.verification_uri_complete }),
        expiresIn: Duration.seconds(body.expires_in ?? 300),
        interval: Duration.seconds(body.interval ?? 5),
      })),
      Effect.withSpan("GrokOAuth.requestDeviceCode"),
    );

    const pollDeviceToken = Effect.fn("GrokOAuth.pollDeviceToken")(function* (deviceCode: Redacted.Redacted<string>) {
      const operation = "xAI device token exchange";
      const body = yield* send(operation, postForm(GROK_TOKEN_URL, {
        grant_type: GROK_DEVICE_CODE_GRANT_TYPE,
        client_id: GROK_OAUTH_CLIENT_ID,
        device_code: Redacted.value(deviceCode),
      }), TokenBody).pipe(
        Effect.mapError((error) => new GrokOAuthError({ operation, reason: deviceFlowReason(error.reason) })),
      );
      return yield* tokens(operation, body);
    });

    const refreshTokens = Effect.fn("GrokOAuth.refreshTokens")(function* (refreshToken: Redacted.Redacted<string>) {
      const operation = "xAI token refresh";
      const body = yield* send(operation, postForm(GROK_TOKEN_URL, {
        grant_type: "refresh_token",
        refresh_token: Redacted.value(refreshToken),
        client_id: GROK_OAUTH_CLIENT_ID,
      }), TokenBody);
      return yield* tokens(operation, body, refreshToken);
    });

    const listModels = Effect.fn("GrokOAuth.listModels")(function* (accessToken: Redacted.Redacted<string>) {
      const body = yield* send(
        "xAI model discovery",
        HttpClientRequest.get(GROK_MODELS_URL).pipe(HttpClientRequest.bearerToken(accessToken)),
        ModelsBody,
      );
      return harnessModels(body.data.flatMap((model) => model.id ?? []));
    });

    return GrokOAuth.of({ requestDeviceCode, pollDeviceToken, refreshTokens, listModels });
  }));
}

/** Reads a non-2xx xAI answer into an `ErrorResponse`. */
const rejection = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
  const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(
    Effect.orElseSucceed((): typeof ErrorBody.Type => ({})),
  );
  const description = body.error_description ?? body.message;
  return yield* new ErrorResponse({
    status: response.status,
    ...(body.error !== undefined && { code: body.error }),
    ...(description !== undefined && { description }),
  });
});

/** The RFC 8628 state a device token poll was answered with, if the error code is one. */
function deviceFlowReason(reason: GrokOAuthError["reason"]): GrokOAuthError["reason"] {
  if (reason._tag !== "ErrorResponse") return reason;
  switch (reason.code) {
    case "authorization_pending": return new AuthorizationPending();
    case "slow_down": return new SlowDown();
    case "access_denied":
    case "authorization_denied": return new AccessDenied();
    case "expired_token": return new DeviceCodeExpired();
    default: return reason;
  }
}
