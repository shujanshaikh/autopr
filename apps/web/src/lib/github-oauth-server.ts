import { createPrivateKey } from "node:crypto";
import { Cache, Clock, Context, DateTime, Duration, Effect, Exit, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { SignJWT } from "jose";

import {
  GithubConnectionError,
  githubRequest,
  GithubRequestError,
} from "#/lib/github-api";
import {
  buildGithubAppInstallUrl,
  decodeGithubAppPrivateKey,
  getTrustedGithubInstallationUrl,
} from "#/lib/github-app-config";
import { GithubAppUserOAuth, githubAppUserToken } from "#/lib/github-app-user-server";
import { optionalEnv, WorkOSClient, type WorkOSError } from "#/lib/workos-client";
import { WorkOSSession } from "#/lib/workos-session";

const INSTALLATION_TOKEN_REUSE_MARGIN = Duration.minutes(5);

const InstallationBody = Schema.Struct({
  id: Schema.optionalKey(Schema.Number),
  html_url: Schema.optionalKey(Schema.String),
  permissions: Schema.optionalKey(Schema.Struct({ contents: Schema.optionalKey(Schema.String) })),
});
const AppBody = Schema.Struct({ slug: Schema.optionalKey(Schema.String) });
const AccessTokenBody = Schema.Struct({
  token: Schema.optionalKey(Schema.String),
  expires_at: Schema.optionalKey(Schema.String),
  repositories: Schema.optionalKey(Schema.Array(Schema.Struct({ full_name: Schema.optionalKey(Schema.String) }))),
});
const MessageBody = Schema.Struct({ message: Schema.optionalKey(Schema.String) });

export type GithubInstallationStatus =
  | { installed: true; installUrl: string; action: "installed" }
  | { installed: false; installUrl: string; action: "install" | "configure" };

const invalidRepository = () => new GithubConnectionError({ message: "Invalid GitHub repository." });

const repositoryCoordinates = (owner: string, repo: string) => {
  const normalizedOwner = owner.trim();
  const normalizedRepo = repo.trim();
  return !normalizedOwner || !normalizedRepo || /[\\/]/.test(normalizedOwner) || /[\\/]/.test(normalizedRepo)
    ? Effect.fail(invalidRepository())
    : Effect.succeed({ owner: normalizedOwner, repo: normalizedRepo });
};

const repoUrl = (owner: string, repo: string) =>
  `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

const TOKEN_PERMISSIONS = {
  contents: { contents: "write" },
  pull_requests: { pull_requests: "read" },
  pull_request_reviews: { pull_requests: "write" },
};

type TokenScope = keyof typeof TOKEN_PERMISSIONS;

export class GithubApp extends Context.Service<GithubApp, {
  readonly installUrl: Effect.Effect<string, GithubConnectionError | GithubRequestError>;
  installationStatus(owner: string, repo: string): Effect.Effect<GithubInstallationStatus, GithubConnectionError | GithubRequestError>;
  repositoryToken(owner: string, repo: string): Effect.Effect<Redacted.Redacted<string>, GithubConnectionError | GithubRequestError>;
  repositoryTokenForFullName(fullName: string): Effect.Effect<Redacted.Redacted<string>, GithubConnectionError | GithubRequestError>;
  pullRequestReadToken(fullName: string): Effect.Effect<Redacted.Redacted<string>, GithubConnectionError | GithubRequestError>;
  pullRequestReviewToken(fullName: string): Effect.Effect<Redacted.Redacted<string>, GithubConnectionError | GithubRequestError>;
}>()("@autopr/web/lib/github-oauth-server/GithubApp") {
  static readonly layer = Layer.effect(GithubApp, Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const appId = Option.map(yield* optionalEnv("GITHUB_APP_ID"), (value) => value.trim());
    const encodedKey = Option.map(yield* optionalEnv("GITHUB_APP_PRIVATE_KEY"), (value) => Redacted.make(value.trim()));

    const appJwt = Effect.gen(function* () {
      if (Option.isNone(appId) || Option.isNone(encodedKey)) {
        return yield* new GithubConnectionError({
          message: "GitHub App sandbox access is not configured. Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY.",
        });
      }
      const key = yield* Effect.try({
        try: () => createPrivateKey(decodeGithubAppPrivateKey(Redacted.value(encodedKey.value))),
        catch: () => new GithubConnectionError({
          message: "GITHUB_APP_PRIVATE_KEY must contain the complete PEM private key downloaded from the Autopr GitHub App.",
        }),
      });
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      return yield* Effect.promise(() => new SignJWT({})
        .setProtectedHeader({ alg: "RS256" })
        .setIssuedAt(now - 60)
        .setIssuer(appId.value)
        .setExpirationTime(now + 9 * 60)
        .sign(key));
    });

    const send = (request: HttpClientRequest.HttpClientRequest) =>
      Effect.flatMap(appJwt, (jwt) => client.execute(githubRequest(jwt)(request))).pipe(
        Effect.catchTag("HttpClientError", (cause) => Effect.fail(new GithubRequestError({ message: cause.message, cause }))),
      );

    const body = <S extends Schema.Decoder<unknown>>(schema: S) => (response: HttpClientResponse.HttpClientResponse) =>
      HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError((cause) => new GithubRequestError({ message: "GitHub returned an unexpected response.", cause })),
      );

    const rejected = (response: HttpClientResponse.HttpClientResponse, fallback: string) =>
      HttpClientResponse.schemaBodyJson(MessageBody)(response).pipe(
        Effect.option,
        Effect.flatMap((message) => Effect.fail(new GithubConnectionError({
          message: Option.flatMap(message, ({ message }) => Option.fromUndefinedOr(message)).pipe(Option.getOrElse(() => fallback)),
        }))),
      );

    const appJson = Effect.fnUntraced(function* <S extends Schema.Decoder<unknown>>(
      request: HttpClientRequest.HttpClientRequest,
      schema: S,
    ) {
      const response = yield* send(request);
      if (response.status === 404) {
        return yield* new GithubConnectionError({
          message: "Install the Autopr GitHub App on this repository before opening it in a sandbox.",
        });
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* rejected(response, "Could not authorize the project repository for sandbox Git access.");
      }
      const decoded: S["Type"] = yield* body(schema)(response);
      return decoded;
    });

    const installUrlCache = yield* Cache.makeWith(() => Effect.gen(function* () {
      const { slug } = yield* appJson(HttpClientRequest.get("https://api.github.com/app"), AppBody);
      if (!slug) return yield* new GithubConnectionError({ message: "GitHub did not return a valid Autopr App slug." });
      return yield* Effect.try({
        try: () => buildGithubAppInstallUrl(slug),
        catch: () => new GithubConnectionError({ message: "GitHub did not return a valid Autopr App slug." }),
      });
    }), {
      capacity: 1,
      timeToLive: Exit.match({ onFailure: () => Duration.zero, onSuccess: () => Duration.infinity }),
    });
    const installUrl = Cache.get(installUrlCache, undefined).pipe(Effect.withSpan("GithubApp.installUrl"));

    const ownerInstallationUrl = Effect.fnUntraced(function* (owner: string) {
      const encodedOwner = encodeURIComponent(owner);
      for (const endpoint of [
        `https://api.github.com/orgs/${encodedOwner}/installation`,
        `https://api.github.com/users/${encodedOwner}/installation`,
      ]) {
        const response = yield* send(HttpClientRequest.get(endpoint));
        if (response.status === 404) continue;
        if (response.status < 200 || response.status >= 300) {
          return yield* rejected(response, "Could not check the Autopr GitHub App installation for this account.");
        }
        const installation = yield* body(InstallationBody)(response);
        return getTrustedGithubInstallationUrl(installation.html_url);
      }
      return undefined;
    });

    const installationStatus = Effect.fn("GithubApp.installationStatus")(function* (
      owner: string,
      repo: string,
    ): Effect.fn.Return<GithubInstallationStatus, GithubConnectionError | GithubRequestError> {
      const coordinates = yield* repositoryCoordinates(owner, repo);
      const response = yield* send(HttpClientRequest.get(`${repoUrl(coordinates.owner, coordinates.repo)}/installation`));

      if (response.status === 404) {
        const [newInstallUrl, existingInstallationUrl] = yield* Effect.all(
          [installUrl, ownerInstallationUrl(coordinates.owner)],
          { concurrency: "unbounded" },
        );
        return existingInstallationUrl
          ? { installed: false, installUrl: existingInstallationUrl, action: "configure" }
          : { installed: false, installUrl: newInstallUrl, action: "install" };
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* rejected(response, "Could not check whether the Autopr GitHub App can access this repository.");
      }

      const installation = yield* body(InstallationBody)(response);
      if (installation.permissions?.contents !== "write") {
        const trusted = getTrustedGithubInstallationUrl(installation.html_url);
        return { installed: false, installUrl: trusted ?? (yield* installUrl), action: "configure" };
      }
      return { installed: true, installUrl: yield* installUrl, action: "installed" };
    });

    const mintRepositoryToken = Effect.fnUntraced(function* (cacheKey: string) {
      const [scope, fullName = ""] = cacheKey.split(" ");
      const [owner = "", repo = ""] = fullName.split("/");
      const installation = yield* appJson(HttpClientRequest.get(`${repoUrl(owner, repo)}/installation`), InstallationBody);
      const access = yield* appJson(
        HttpClientRequest.post(`https://api.github.com/app/installations/${installation.id}/access_tokens`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            repositories: [repo],
            permissions: TOKEN_PERMISSIONS[scope as TokenScope] ?? TOKEN_PERMISSIONS.contents,
          }),
        ),
        AccessTokenBody,
      );
      if (!access.token) return yield* new GithubConnectionError({ message: "GitHub did not issue a repository access token." });
      if (access.repositories && !access.repositories.some((entry) => entry.full_name?.toLowerCase() === fullName)) {
        return yield* new GithubConnectionError({ message: "GitHub issued a token for a different repository." });
      }
      const now = yield* DateTime.now;
      const expiresAt = Option.fromUndefinedOr(access.expires_at).pipe(Option.flatMap(DateTime.make));
      const lifetime = Option.match(expiresAt, {
        onNone: () => Duration.minutes(50),
        onSome: (expiry) => Duration.millis(Math.max(0, DateTime.toEpochMillis(expiry) - DateTime.toEpochMillis(now))),
      });
      return { token: Redacted.make(access.token), reuseFor: Duration.subtract(lifetime, INSTALLATION_TOKEN_REUSE_MARGIN) };
    });

    const repositoryTokens = yield* Cache.makeWith(mintRepositoryToken, {
      capacity: 1_000,
      timeToLive: Exit.match({
        onFailure: () => Duration.zero,
        onSuccess: ({ reuseFor }) => Duration.isNegative(reuseFor) ? Duration.zero : reuseFor,
      }),
    });

    const scopedToken = Effect.fnUntraced(function* (scope: TokenScope, owner: string, repo: string) {
      const coordinates = yield* repositoryCoordinates(owner, repo);
      const { token } = yield* Cache.get(repositoryTokens, `${scope} ${`${coordinates.owner}/${coordinates.repo}`.toLowerCase()}`);
      return token;
    });

    const repositoryToken = Effect.fn("GithubApp.repositoryToken")(function* (owner: string, repo: string) {
      return yield* scopedToken("contents", owner, repo);
    });

    const forFullName = (scope: TokenScope, fullName: string) => {
      const [owner, repo, ...extra] = fullName.split("/");
      return !owner || !repo || extra.length > 0 ? Effect.fail(invalidRepository()) : scopedToken(scope, owner, repo);
    };

    return GithubApp.of({
      installUrl,
      installationStatus,
      repositoryToken,
      repositoryTokenForFullName: (fullName) => forFullName("contents", fullName),
      pullRequestReadToken: (fullName) => forFullName("pull_requests", fullName),
      pullRequestReviewToken: (fullName) => forFullName("pull_request_reviews", fullName),
    });
  }));
}

function workOSMessage(message: string) {
  return message.includes("Data Integration not found") || message.includes("slug=github")
    ? "GitHub is not configured in WorkOS Pipes. Add the GitHub provider in WorkOS Pipes before connecting repositories."
    : message;
}

const AuthorizeBody = Schema.Struct({ url: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String) });

export class GithubAccount extends Context.Service<GithubAccount, {
  oauthToken(userId: string, organizationId?: string | null): Effect.Effect<Redacted.Redacted<string>, GithubConnectionError | WorkOSError>;
  authorizationUrl(options: { userId: string; organizationId?: string | null; returnTo?: string }): Effect.Effect<
    string,
    GithubConnectionError | GithubRequestError | WorkOSError
  >;
  widgetToken(userId: string, organizationId?: string): Effect.Effect<string, GithubConnectionError | WorkOSError>;
}>()("@autopr/web/lib/github-oauth-server/GithubAccount") {
  static readonly layer = Layer.effect(GithubAccount, Effect.gen(function* () {
    const workos = yield* WorkOSClient;
    const client = yield* HttpClient.HttpClient;
    const appUserOAuth = yield* GithubAppUserOAuth;

    const appUserToken = (userId: string) => githubAppUserToken(userId).pipe(
      Effect.provideService(WorkOSClient, workos),
      Effect.provideService(GithubAppUserOAuth, appUserOAuth),
      Effect.map(Option.map((grant) => Redacted.make(grant.accessToken))),
      Effect.catch((error) => Effect.as(Effect.logWarning("Could not load the GitHub App user token", error), Option.none())),
    );

    const oauthToken = Effect.fn("GithubAccount.oauthToken")(function* (userId: string, organizationId?: string | null) {
      const appUser = yield* appUserToken(userId);
      if (Option.isSome(appUser)) return appUser.value;
      yield* workos.apiKey;
      const response = yield* workos.use((sdk) => sdk.pipes.getAccessToken({ provider: "github", userId, organizationId })).pipe(
        Effect.mapError((error) => new GithubConnectionError({
          message: error.cause instanceof Error ? workOSMessage(error.message) : "Could not load the connected GitHub token.",
        })),
      );
      if (!response.active) {
        return yield* new GithubConnectionError({
          message: response.error === "needs_reauthorization" ? "Reconnect GitHub to continue." : "Connect GitHub to continue.",
        });
      }
      const token = response.accessToken.accessToken;
      if (!token) return yield* new GithubConnectionError({ message: "Connect GitHub to continue." });
      if (response.accessToken.missingScopes.length > 0) {
        return yield* new GithubConnectionError({
          message: `Reconnect GitHub with the required scopes: ${response.accessToken.missingScopes.join(", ")}.`,
        });
      }
      return Redacted.make(token);
    });

    const authorizationUrl = Effect.fn("GithubAccount.authorizationUrl")(function* (options: {
      userId: string;
      organizationId?: string | null;
      returnTo?: string;
    }) {
      const apiKey = yield* workos.apiKey;
      const response = yield* client.execute(
        HttpClientRequest.post("https://api.workos.com/data-integrations/github/authorize").pipe(
          HttpClientRequest.bearerToken(apiKey),
          HttpClientRequest.bodyJsonUnsafe({
            user_id: options.userId,
            return_to: options.returnTo,
            ...(options.organizationId ? { organization_id: options.organizationId } : {}),
          }),
        ),
      ).pipe(Effect.catchTag("HttpClientError", (cause) => Effect.fail(new GithubRequestError({ message: cause.message, cause }))));
      const body = yield* HttpClientResponse.schemaBodyJson(AuthorizeBody)(response).pipe(
        Effect.orElseSucceed((): typeof AuthorizeBody.Type => ({})),
      );
      if (response.status < 200 || response.status >= 300 || !body.url) {
        return yield* new GithubConnectionError({
          message: workOSMessage(body.message ?? "") || "Could not start GitHub authorization.",
        });
      }
      return body.url;
    });

    const widgetToken = Effect.fn("GithubAccount.widgetToken")(function* (userId: string, organizationId?: string) {
      if (!organizationId) {
        return yield* new GithubConnectionError({ message: "Select or create a WorkOS organization before connecting GitHub." });
      }
      const { token } = yield* workos.use((sdk) => sdk.widgets.createToken({ userId, organizationId }));
      return token;
    });

    return GithubAccount.of({ oauthToken, authorizationUrl, widgetToken });
  }));
}

export const currentUserGithubToken = Effect.gen(function* () {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  return yield* GithubAccount.use((account) => account.oauthToken(auth.user.id, auth.organizationId));
});

export function safeErrorMessage(error: unknown, fallback = "Something went wrong.") {
  return error instanceof Error ? error.message : fallback;
}
