import { WorkOS } from "@workos-inc/node";
import { Config, Context, Effect, Layer, Option, Predicate, Redacted, Schema } from "effect";

export const optionalEnv = (name: string) =>
  Config.option(Config.String(name)).pipe(Config.map(Option.filter((value) => value.trim() !== "")));

export class WorkOSError extends Schema.TaggedError<WorkOSError>()("WorkOSError", {
  message: Schema.String,
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  static fromCause(cause: unknown) {
    return new WorkOSError({
      message: cause instanceof Error ? cause.message : "WorkOS request failed.",
      status: Predicate.hasProperty(cause, "status") && Predicate.isNumber(cause.status) ? cause.status : undefined,
      cause,
    });
  }

  get isRefusal() {
    return this.status !== undefined && this.status >= 400 && this.status < 500 && this.status !== 429;
  }
}

const notConfigured = (message: string) => new WorkOSError({ message });

export class WorkOSClient extends Context.Service<WorkOSClient, {
  readonly apiKey: Effect.Effect<Redacted.Redacted<string>, WorkOSError>;
  readonly clientId: Effect.Effect<string, WorkOSError>;
  use<A>(f: (workos: WorkOS) => Promise<A>): Effect.Effect<A, WorkOSError>;
  vault<A>(f: (vault: WorkOS["vault"]) => Promise<A>): Effect.Effect<A, WorkOSError>;
}>()("@autopr/web/lib/workos-client/WorkOSClient") {
  static readonly make = (options: { workos: Option.Option<WorkOS>; apiKey: Option.Option<Redacted.Redacted<string>>; clientId: Option.Option<string> }) => {
    const workos = Option.match(options.workos, {
      onNone: () => Effect.fail(notConfigured("WorkOS is not configured. Set WORKOS_API_KEY.")),
      onSome: Effect.succeed,
    });
    const use = <A>(f: (workos: WorkOS) => Promise<A>) =>
      Effect.flatMap(workos, (client) => Effect.tryPromise({ try: () => f(client), catch: (cause) => WorkOSError.fromCause(cause) }));
    return WorkOSClient.of({
      apiKey: Option.match(options.apiKey, {
        onNone: () => Effect.fail(notConfigured("WorkOS is not configured. Set WORKOS_API_KEY.")),
        onSome: Effect.succeed,
      }),
      clientId: Option.match(options.clientId, {
        onNone: () => Effect.fail(notConfigured("Set WORKOS_CLIENT_ID before authenticating.")),
        onSome: Effect.succeed,
      }),
      use,
      vault: (f) => use((client) => f(client.vault)).pipe(
        Effect.mapError(({ status }) => new WorkOSError({ message: "Vault request failed.", status })),
      ),
    });
  };

  static readonly layer = Layer.effect(WorkOSClient, Effect.gen(function* () {
    const apiKey = yield* optionalEnv("WORKOS_API_KEY");
    const clientId = yield* optionalEnv("WORKOS_CLIENT_ID");
    return WorkOSClient.make({
      workos: Option.map(apiKey, (key) => new WorkOS(key)),
      apiKey: Option.map(apiKey, Redacted.make),
      clientId,
    });
  }));

  static readonly layerTest = (workos: Partial<WorkOS>) =>
    Layer.succeed(WorkOSClient, WorkOSClient.make({
      workos: Option.some(workos as WorkOS),
      apiKey: Option.some(Redacted.make("test-workos-key")),
      clientId: Option.some("client_test"),
    }));
}
