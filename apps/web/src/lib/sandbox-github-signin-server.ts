import "@tanstack/react-start/server-only";

import { installGithubCredentials, removeGithubCredentials, SANDBOX_HOME, Sandboxes } from "@autopr/agent/sandbox";
import { type Duration, Effect, Option, Ref, Schedule, type Scope, Semaphore } from "effect";

import { githubAppUserToken, TURN_TOKEN_MIN_LIFETIME } from "#/lib/github-app-user-server";

export interface SandboxGithubLogin {
  readonly sandboxId: string;
  readonly holder: string;
  readonly userId: string;
}

export function githubTurnContext(login: string | undefined) {
  return login
    ? `GitHub: git and gh are signed in as @${login} for this turn, so pushes and pull requests appear as the user.`
    : "GitHub: the user has not connected GitHub in Autopr's Settings, so git push and gh cannot authenticate. If the user asks for a push or pull request, ask them to connect GitHub in Settings, or to use the Create PR button.";
}

const session = (sandboxId: string) => Effect.map(
  Sandboxes.use((sandboxes) => sandboxes.connect({ sandboxId })),
  ({ sandbox, sdk }) => ({ sandbox, sdk, workDir: SANDBOX_HOME }),
);

export const signInSandboxToGithub = Effect.fn("signInSandboxToGithub")(function* (login: SandboxGithubLogin) {
  const grant = yield* githubAppUserToken(login.userId, TURN_TOKEN_MIN_LIFETIME);
  if (Option.isNone(grant)) return undefined;
  const { accessToken, login: username, name, email } = grant.value;
  yield* installGithubCredentials(yield* session(login.sandboxId), login.holder, { token: accessToken, username, name, email });
  return username;
});

export const signOutSandboxFromGithub = Effect.fn("signOutSandboxFromGithub")(function* (login: Omit<SandboxGithubLogin, "userId">) {
  yield* removeGithubCredentials(yield* session(login.sandboxId), login.holder);
});

export const holdGithubLogin = Effect.fnUntraced(function* <E1, E2>(options: {
  signIn: Effect.Effect<string | undefined, E1>;
  signOut: Effect.Effect<void, E2>;
  every: Duration.Input;
}): Effect.fn.Return<string | undefined, never, Scope.Scope> {
  const writing = yield* Semaphore.make(1);
  const signedOut = yield* Ref.make(false);
  const exclusive = <A, E>(effect: Effect.Effect<A, E>) => writing.withPermits(1)(Effect.uninterruptible(effect));
  yield* Effect.addFinalizer(() => exclusive(Ref.set(signedOut, true).pipe(
    Effect.andThen(options.signOut),
    Effect.catch((error) => Effect.logWarning("Could not sign the thread machine out of GitHub", error)),
  )));
  const sync = exclusive(Effect.gen(function* () {
    if (yield* Ref.get(signedOut)) return undefined;
    return yield* options.signIn;
  }).pipe(
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not sign the thread machine in to GitHub", error), undefined)),
  ));
  const signedIn = yield* sync;
  if (signedIn) yield* Effect.forkScoped(Effect.repeat(Effect.andThen(Effect.sleep(options.every), sync), Schedule.forever));
  return signedIn;
});
