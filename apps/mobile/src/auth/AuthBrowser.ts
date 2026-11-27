import { Context, Effect, Layer, Option, Schema } from "effect";
import * as WebBrowser from "expo-web-browser";

export class AuthBrowserError extends Schema.TaggedError<AuthBrowserError>()("AuthBrowserError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "The sign-in page could not be opened.";
  }
}

export class AuthBrowser extends Context.Service<AuthBrowser, {
  openAuthSession(url: string, redirectUri: string): Effect.Effect<Option.Option<string>, AuthBrowserError>;
}>()("@autopr/mobile/auth/AuthBrowser") {
  static readonly layer = Layer.sync(AuthBrowser)(() => {
    WebBrowser.maybeCompleteAuthSession();
    return AuthBrowser.of({
      openAuthSession: (url, redirectUri) => Effect.tryPromise({
        try: () => WebBrowser.openAuthSessionAsync(url, redirectUri),
        catch: (cause) => new AuthBrowserError({ cause }),
      }).pipe(Effect.map((result) => result.type === "success" ? Option.some(result.url) : Option.none())),
    });
  });
}
