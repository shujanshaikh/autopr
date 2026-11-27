import { Context, Effect, Layer, Option, Schema } from "effect";
import * as WebBrowser from "expo-web-browser";

/** The system browser could not open the sign-in page. */
export class AuthBrowserError extends Schema.TaggedError<AuthBrowserError>()("AuthBrowserError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "The sign-in page could not be opened.";
  }
}

/** The system browser session a sign-in runs in. */
export class AuthBrowser extends Context.Service<AuthBrowser, {
  /** Opens `url` and waits for a redirect to `redirectUri`; none when the user dismissed the browser. */
  openAuthSession(url: string, redirectUri: string): Effect.Effect<Option.Option<string>, AuthBrowserError>;
}>()("@autopr/mobile/auth/AuthBrowser") {
  static readonly layer = Layer.sync(AuthBrowser)(() => {
    // Completes a sign-in that redirected back into a web build of the app.
    WebBrowser.maybeCompleteAuthSession();
    return AuthBrowser.of({
      openAuthSession: (url, redirectUri) => Effect.tryPromise({
        try: () => WebBrowser.openAuthSessionAsync(url, redirectUri),
        catch: (cause) => new AuthBrowserError({ cause }),
      }).pipe(Effect.map((result) => result.type === "success" ? Option.some(result.url) : Option.none())),
    });
  });
}
