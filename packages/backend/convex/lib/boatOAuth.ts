import { Clock, Config, Context, Duration, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

export const BOAT_SCOPES = [
  "account.read",
  "sandbox.read",
  "sandbox.create",
  "sandbox.resume",
  "sandbox.fork",
  "sandbox.update",
  "sandbox.stop",
  "sandbox.delete-own",
  "exec",
  "file.read",
  "file.write",
  "desktop",
  "host",
  "snapshot.read",
  "snapshot.write",
] as const;

export const BOAT_REQUIRED_SCOPES = BOAT_SCOPES.filter((scope) => scope !== "account.read");

const BOAT_ORIGIN = "https://boat.dev";
const REQUEST_TIMEOUT = Duration.seconds(15);

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.Number,
  scope: Schema.optional(Schema.String),
});
const ErrorResponse = Schema.Struct({ error: Schema.String, error_description: Schema.optional(Schema.String) });
const decodeError = Schema.decodeUnknownOption(ErrorResponse);
const Profile = Schema.Struct({
  user: Schema.Struct({
    login: Schema.optional(Schema.NullOr(Schema.String)),
    email: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});

export interface BoatTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly scope: string;
}

export class BoatOAuthError extends Schema.TaggedError<BoatOAuthError>()("BoatOAuthError", {
  message: Schema.String,
  revoked: Schema.Boolean,
  cause: Schema.optional(Schema.Defect()),
}) {}

const failure = (message: string, cause?: unknown) => new BoatOAuthError({ message, revoked: false, cause });

export class BoatOAuth extends Context.Service<BoatOAuth, {
  authorizationUrl(options: { redirectUri: string; state: string; codeChallenge: string }): Effect.Effect<string, BoatOAuthError>;
  exchangeCode(options: { code: string; codeVerifier: string; redirectUri: string }): Effect.Effect<BoatTokens, BoatOAuthError>;
  refresh(refreshToken: string): Effect.Effect<BoatTokens, BoatOAuthError>;
  revoke(refreshToken: string): Effect.Effect<void, BoatOAuthError>;
  profile(accessToken: string): Effect.Effect<{ login?: string; email?: string }, BoatOAuthError>;
}>()("@autopr/backend/BoatOAuth") {
  static readonly layer = Layer.effect(BoatOAuth, Effect.gen(function* () {
    const clientId = yield* Config.option(Config.String("BOAT_OAUTH_CLIENT_ID"));
    const clientSecret = yield* Config.option(Config.Redacted("BOAT_OAUTH_CLIENT_SECRET"));
    const client = yield* HttpClient.HttpClient;

    const requireClientId = Option.match(clientId, {
      onNone: () => Effect.fail(failure("Boat sign-in is not set up on this server. Set BOAT_OAUTH_CLIENT_ID.")),
      onSome: Effect.succeed,
    });

    const send = <A>(request: HttpClientRequest.HttpClientRequest, read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, BoatOAuthError>) =>
      client.execute(request).pipe(
        Effect.flatMap(read),
        Effect.timeoutOrElse({ duration: REQUEST_TIMEOUT, orElse: () => Effect.fail(failure("Boat did not answer in time.")) }),
        Effect.catchTag("HttpClientError", (cause) => Effect.fail(failure(`Could not reach Boat: ${cause.message}`, cause))),
      );

    const rejectedToken = (response: HttpClientResponse.HttpClientResponse) => response.json.pipe(
      Effect.option,
      Effect.map(Option.flatMap(decodeError)),
      Effect.map(Option.getOrUndefined),
      Effect.flatMap((error) => {
        const code = error?.error;
        const description = error?.error_description;
        return Effect.annotateCurrentSpan({ "http.status": response.status, "oauth.error": code ?? "none" }).pipe(
          Effect.andThen(Effect.fail(new BoatOAuthError({
            message: description ?? `Boat rejected the token request (${code ?? response.status}).`,
            revoked: code === "invalid_grant",
          }))),
        );
      }),
    );

    const tokenRequest = Effect.fnUntraced(function* (grant: Record<string, string>) {
      const id = yield* requireClientId;
      const body = {
        ...grant,
        client_id: id,
        ...Option.match(clientSecret, { onNone: () => ({}), onSome: (secret) => ({ client_secret: Redacted.value(secret) }) }),
      };
      const requestedAt = yield* Clock.currentTimeMillis;
      return yield* send(
        HttpClientRequest.post(`${BOAT_ORIGIN}/api/boat/oauth2/token`).pipe(HttpClientRequest.bodyUrlParams(body)),
        (response) => response.status >= 200 && response.status < 300
          ? HttpClientResponse.schemaBodyJson(TokenResponse)(response).pipe(
              Effect.map((tokens): BoatTokens => ({
                accessToken: tokens.access_token,
                refreshToken: tokens.refresh_token,
                expiresAt: requestedAt + tokens.expires_in * 1_000,
                scope: tokens.scope ?? BOAT_SCOPES.join(" "),
              })),
              Effect.mapError((cause) => failure("Boat returned an unexpected token response.", cause)),
            )
          : rejectedToken(response),
      );
    });

    return BoatOAuth.of({
      authorizationUrl: Effect.fn("BoatOAuth.authorizationUrl")(function* ({ redirectUri, state, codeChallenge }) {
        const url = new URL(`${BOAT_ORIGIN}/api/boat/oauth2/authorize`);
        url.search = new URLSearchParams({
          response_type: "code",
          client_id: yield* requireClientId,
          redirect_uri: redirectUri,
          scope: BOAT_SCOPES.join(" "),
          state,
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        }).toString();
        return url.toString();
      }),
      exchangeCode: ({ code, codeVerifier, redirectUri }) =>
        tokenRequest({ grant_type: "authorization_code", code, code_verifier: codeVerifier, redirect_uri: redirectUri }).pipe(
          Effect.withSpan("BoatOAuth.exchangeCode"),
        ),
      refresh: (refreshToken) =>
        tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken }).pipe(Effect.withSpan("BoatOAuth.refresh")),
      revoke: (refreshToken) => send(
        HttpClientRequest.post(`${BOAT_ORIGIN}/api/boat/oauth2/revoke`).pipe(HttpClientRequest.bodyUrlParams({ token: refreshToken })),
        (response) => response.status >= 200 && response.status < 300
          ? Effect.void
          : Effect.fail(failure(`Boat could not revoke the connection (${response.status}).`)),
      ).pipe(Effect.withSpan("BoatOAuth.revoke")),
      profile: (accessToken) => send(
        HttpClientRequest.get(`${BOAT_ORIGIN}/api/v1/me`).pipe(HttpClientRequest.bearerToken(accessToken)),
        (response) => response.status >= 200 && response.status < 300
          ? HttpClientResponse.schemaBodyJson(Profile)(response).pipe(
              Effect.map(({ user }) => ({ login: user.login ?? undefined, email: user.email ?? undefined })),
              Effect.mapError((cause) => failure("Boat returned an unexpected profile.", cause)),
            )
          : Effect.fail(failure(`Boat could not load the account profile (${response.status}).`)),
      ).pipe(Effect.withSpan("BoatOAuth.profile")),
    });
  }));
}
