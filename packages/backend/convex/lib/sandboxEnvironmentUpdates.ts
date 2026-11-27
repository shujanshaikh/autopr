"use node";

import { DaytonaClient, E2B_ENV_MANIFEST, Sandboxes, type SandboxError } from "@autopr/agent/sandbox";
import { DaytonaNotFoundError, Sandbox as DaytonaSandbox } from "@daytona/sdk";
import { Clock, Context, Effect, Layer, Predicate, Schema } from "effect";
import { Secret } from "e2b";

import { internal } from "../_generated/api";
import type { SandboxEnvironment } from "../projects";
import { type ActionContext, runMutation, runQuery } from "./action";
import { ClientError, type ConvexFailure, errorMessage, reportAs, thrownMessage } from "./errors";
import { requireNativeProvider } from "./projectSandbox";
import { ENV_NAME_PATTERN, MAX_ENV_IMPORT_COUNT } from "./sandboxEnvironment";

const MAX_ENV_VALUE_LENGTH = 64 * 1024;
const MAX_BULK_ENV_VALUE_LENGTH = 512 * 1024;

type EnvironmentEntry = { envName: string; value: string };
type StoredSecret = SandboxEnvironment["sandboxSecrets"][number];

/** A provider rejected an environment variable or secret operation. `cause` is what it threw. */
export class EnvironmentProviderError extends Schema.TaggedError<EnvironmentProviderError>()("EnvironmentProviderError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** The provider has no secret with this ID, as when an earlier delete already removed it. */
export class SecretNotFound extends Schema.TaggedError<SecretNotFound>()("SecretNotFound", {
  secretId: Schema.String,
}) {}

const providerCall = <A>(evaluate: () => PromiseLike<A>) =>
  Effect.tryPromise({
    try: async () => await evaluate(),
    catch: (cause) => new EnvironmentProviderError({ message: errorMessage(cause), cause }),
  });

/** E2B's secret store. Tests replace it with `Layer.succeed(E2BSecrets, ...)`. */
export class E2BSecrets extends Context.Service<E2BSecrets, {
  create(name: string, value: string, metadata: Record<string, string>): Effect.Effect<{ secretId: string; name: string }, EnvironmentProviderError>;
  /** Deletes a secret; one E2B no longer has is already deleted. */
  destroy(secretId: string): Effect.Effect<void, EnvironmentProviderError>;
}>()("@autopr/backend/E2BSecrets") {
  static readonly layer = Layer.succeed(E2BSecrets, E2BSecrets.of({
    create: (name, value, metadata) =>
      providerCall(() => Secret.create(name, value, { metadata })).pipe(
        Effect.map((secret) => ({ secretId: secret.secretId, name: secret.name })),
      ),
    destroy: (secretId) => providerCall(() => Secret.destroy(secretId)).pipe(Effect.asVoid),
  }));
}

/** Deletes a Daytona secret, failing with `SecretNotFound` when Daytona no longer has it. */
export const deleteDaytonaSecret = Effect.fnUntraced(function* (secretId: string) {
  const client = yield* yield* DaytonaClient;
  yield* Effect.tryPromise({
    try: () => client.secret.delete(secretId),
    catch: (cause) =>
      cause instanceof DaytonaNotFoundError || (Predicate.hasProperty(cause, "statusCode") && cause.statusCode === 404)
        ? new SecretNotFound({ secretId })
        : new EnvironmentProviderError({ message: errorMessage(cause), cause }),
  });
});

function validateEntry(entry: EnvironmentEntry) {
  const envName = entry.envName.trim();
  if (!ENV_NAME_PATTERN.test(envName) || envName.length > 128) {
    return Effect.fail(new ClientError({
      code: "INVALID_ENV_NAME",
      message: "Variable names must start with a letter or underscore and contain only letters, numbers, and underscores.",
    }));
  }
  if (!entry.value || entry.value.length > MAX_ENV_VALUE_LENGTH) {
    return Effect.fail(new ClientError({
      code: "INVALID_ENV_VALUE",
      message: `Environment values must be between 1 and ${MAX_ENV_VALUE_LENGTH.toLocaleString()} characters.`,
    }));
  }
  return Effect.succeed({ envName, value: entry.value });
}

function e2bSecretName(projectId: string, envName: string, operationId: string) {
  return `autopr-${projectId}-${envName}-${operationId}`;
}

/** The project's E2B environment lock, held while an update rewrites the secret manifest. */
type EnvironmentLock = {
  /** The project's environment as of acquiring the lock. */
  project: SandboxEnvironment;
  operationId: string;
  /** Extends the lock; false once a newer update has replaced it. */
  renew: Effect.Effect<boolean, ConvexFailure, ActionContext>;
};

const lockLost = () => new ClientError({ code: "SANDBOX_ENVIRONMENT_UPDATE_LOCK_LOST" });

export type EnvironmentUpdateFailure =
  | ClientError
  | ConvexFailure
  | SandboxError
  | EnvironmentProviderError
  | SecretNotFound;

/**
 * Project environment variables, on Daytona and E2B sandboxes. Daytona sets
 * them on the sandbox; E2B keeps each in a secret its sandbox reads through
 * a manifest file.
 */
export class SandboxEnvironmentUpdates extends Context.Service<SandboxEnvironmentUpdates, {
  /** Sets every entry, replacing variables of the same name. */
  import(
    authorId: string,
    projectId: string,
    entries: ReadonlyArray<EnvironmentEntry>,
  ): Effect.Effect<{ importedCount: number; restarted: boolean }, EnvironmentUpdateFailure, ActionContext>;
  remove(authorId: string, projectId: string, envName: string): Effect.Effect<null, EnvironmentUpdateFailure, ActionContext>;
}>()("@autopr/backend/SandboxEnvironmentUpdates") {
  static readonly layer: Layer.Layer<SandboxEnvironmentUpdates, never, Sandboxes | E2BSecrets | DaytonaClient> =
    Layer.effect(SandboxEnvironmentUpdates, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;
    const secrets = yield* E2BSecrets;
    const daytonaClient = yield* DaytonaClient;
    const deleteDaytona = (secretId: string) =>
      deleteDaytonaSecret(secretId).pipe(Effect.provideService(DaytonaClient, daytonaClient));

    /** The started Daytona sandbox's own SDK object, which sets its env and secrets. */
    const daytonaSandbox = Effect.fnUntraced(function* (sandboxId: string) {
      const { runtime } = yield* sandboxes.start({ provider: "daytona", sandboxId });
      if (!(runtime instanceof DaytonaSandbox)) return yield* Effect.die(new Error("Not a Daytona sandbox."));
      return runtime;
    });

    /**
     * Runs an E2B environment update under the project's environment lock. E2B
     * reads secrets through a manifest file inside the sandbox, so concurrent
     * updates would overwrite each other's manifest.
     */
    const withE2BLock = <A, E>(
      authorId: string,
      projectId: string,
      update: (lock: EnvironmentLock) => Effect.Effect<A, E, ActionContext>,
    ) => {
      const lockArgs = { authorId, projectId, operationId: crypto.randomUUID() };
      return Effect.acquireUseRelease(
        runMutation(internal.projects.acquireSandboxEnvironmentUpdateInternal, lockArgs),
        (project) => update({
          project,
          operationId: lockArgs.operationId,
          renew: runMutation(internal.projects.renewSandboxEnvironmentUpdateInternal, lockArgs),
        }),
        () => runMutation(internal.projects.releaseSandboxEnvironmentUpdateInternal, lockArgs).pipe(
          // The lock expires on its own after ten minutes.
          Effect.catch((error) => Effect.logWarning("Failed to release the sandbox environment lock", error)),
        ),
      );
    };

    const requireLock = (lock: EnvironmentLock) =>
      Effect.flatMap(lock.renew, (held) => held ? Effect.void : Effect.fail(lockLost()));

    /**
     * Rewrites the E2B secret manifest. The lock is renewed after the sandbox
     * resumes and right before the write, because a resume can outlast it.
     * Returns false, without writing, once the lock is lost.
     */
    const writeManifest = Effect.fnUntraced(function* (
      lock: EnvironmentLock,
      manifest: ReadonlyArray<{ envName: string; secretName: string }>,
      beforeWrite: Effect.Effect<unknown, ConvexFailure, ActionContext> = Effect.void,
    ) {
      const { sdk } = yield* sandboxes.connect({ provider: "e2b", sandboxId: lock.project.sandboxId });
      if (!(yield* lock.renew)) return false;
      yield* beforeWrite;
      const contents = JSON.stringify(Object.fromEntries(manifest.map((secret) => [secret.envName, secret.secretName])));
      yield* providerCall(() => sdk.files.write(E2B_ENV_MANIFEST, contents));
      return true;
    });

    const importE2B = (authorId: string, projectId: string, entries: ReadonlyArray<EnvironmentEntry>) =>
      withE2BLock(authorId, projectId, (lock) => {
        const importedNames = new Set(entries.map((entry) => entry.envName));
        let created: StoredSecret[] = [];
        let manifestUpdated = false;
        let committed = false;

        const update = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          // Every create settles before a rollback, including successes after a failure.
          const [updated, failures] = yield* Effect.partition(entries, (entry) =>
            secrets.create(e2bSecretName(projectId, entry.envName, lock.operationId), entry.value, {
              autoprProjectId: projectId,
              envName: entry.envName,
            }).pipe(Effect.map((secret): StoredSecret => ({
              envName: entry.envName,
              secretId: secret.secretId,
              secretName: secret.name,
              hosts: [],
              updatedAt: now,
            }))), { concurrency: "unbounded" });
          created = updated;
          if (failures[0]) return yield* failures[0];

          const manifest = [...lock.project.sandboxSecrets.filter((secret) => !importedNames.has(secret.envName)), ...updated];
          if (!(yield* writeManifest(lock, manifest))) return yield* lockLost();
          manifestUpdated = true;
          yield* requireLock(lock);
          yield* runMutation(internal.projects.upsertSandboxSecretsInternal, {
            authorId,
            projectId,
            operationId: lock.operationId,
            secrets: updated,
          });
          committed = true;

          const replaced = lock.project.sandboxSecrets.filter((secret) => importedNames.has(secret.envName));
          const [, destroyFailures] = yield* Effect.partition(replaced, (secret) => secrets.destroy(secret.secretId), {
            concurrency: "unbounded",
          });
          yield* Effect.forEach(destroyFailures, (failure) => Effect.logWarning("Failed to delete a replaced E2B secret", failure));
          return { importedCount: entries.length, restarted: false };
        });

        return update.pipe(Effect.catch((error) => Effect.gen(function* () {
          const rollbackErrors: unknown[] = [];
          if (!committed) {
            if (manifestUpdated) {
              const restored = yield* Effect.result(writeManifest(lock, lock.project.sandboxSecrets));
              if (restored._tag === "Failure") rollbackErrors.push(restored.failure);
            }
            const [, destroyFailures] = yield* Effect.partition(created, (secret) => secrets.destroy(secret.secretId), {
              concurrency: "unbounded",
            });
            rollbackErrors.push(...destroyFailures);
          }
          if (rollbackErrors.length > 0) yield* Effect.logWarning("E2B environment import rollback failed", rollbackErrors);
          return yield* new ClientError({
            code: "SANDBOX_ENV_UPDATE_FAILED",
            message: rollbackErrors.length > 0 ? "E2B environment import and rollback failed." : thrownMessage(error),
          });
        })));
      });

    const importDaytona = (
      authorId: string,
      projectId: string,
      project: SandboxEnvironment,
      entries: ReadonlyArray<EnvironmentEntry>,
    ) => {
      const importedNames = new Set(entries.map((entry) => entry.envName));
      // Variables used to be stored as Daytona secrets; an import replaces them.
      const legacySecrets = project.sandboxSecrets.filter((secret) => importedNames.has(secret.envName));
      const secretMap = (kept: ReadonlyArray<StoredSecret>) =>
        Object.fromEntries(kept.map((secret) => [secret.envName, secret.secretName]));
      let environmentUpdated = false;

      return Effect.gen(function* () {
        const sandbox = yield* daytonaSandbox(project.sandboxId);
        if (legacySecrets.length > 0) {
          yield* providerCall(() =>
            sandbox.updateSecrets(secretMap(project.sandboxSecrets.filter((secret) => !importedNames.has(secret.envName)))));
        }
        yield* providerCall(() => sandbox.updateEnv(Object.fromEntries(entries.map((entry) => [entry.envName, entry.value]))));
        environmentUpdated = true;

        const now = yield* Clock.currentTimeMillis;
        yield* runMutation(internal.projects.upsertSandboxEnvironmentVariablesInternal, {
          authorId,
          projectId,
          variables: entries.map((entry) => ({ envName: entry.envName, updatedAt: now })),
        });
        yield* Effect.forEach(legacySecrets, (secret) =>
          deleteDaytona(secret.secretId).pipe(
            Effect.catch((error) => Effect.logWarning("Failed to delete a replaced Daytona secret", error)),
          ), { discard: true });
        return { importedCount: entries.length, restarted: false };
      }).pipe(
        Effect.tapError(() => environmentUpdated || legacySecrets.length === 0
          ? Effect.void
          // Fetched without starting it: a stopped sandbox's secrets can still be restored.
          : Effect.flatMap(daytonaClient, (client) => providerCall(async () => {
              const sandbox = await client.get(project.sandboxId);
              await sandbox.updateSecrets(secretMap(project.sandboxSecrets));
            })).pipe(
              Effect.catch((error) => Effect.logWarning("Failed to restore Daytona secrets after a failed import", error)),
            )),
        reportAs("SANDBOX_ENV_UPDATE_FAILED"),
      );
    };

    const removeE2B = (authorId: string, projectId: string, envName: string) =>
      withE2BLock(authorId, projectId, (lock) => {
        const lockedSecret = lock.project.sandboxSecrets.find((secret) => secret.envName === envName);
        const lockedVariable = lock.project.sandboxEnvironmentVariables.find((variable) => variable.envName === envName);
        if (!lockedSecret && !lockedVariable) return Effect.succeed(null);
        let manifestUpdated = false;
        let committed = false;

        const update = Effect.gen(function* () {
          const remaining = lock.project.sandboxSecrets.filter((secret) => secret.envName !== envName);
          if (!(yield* writeManifest(lock, remaining))) return yield* lockLost();
          manifestUpdated = true;
          yield* requireLock(lock);
          yield* runMutation(internal.projects.removeSandboxEnvironmentVariableInternal, {
            authorId,
            projectId,
            envName,
            operationId: lock.operationId,
          });
          committed = true;
          if (lockedSecret) yield* secrets.destroy(lockedSecret.secretId);
          return null;
        });

        return update.pipe(Effect.catch((error) => Effect.gen(function* () {
          let rollbackFailed = false;
          if (manifestUpdated) {
            // Keep the secret reference so a failed provider deletion can be retried.
            const keepReference = committed && lockedSecret
              ? runMutation(internal.projects.upsertSandboxSecretsInternal, {
                  authorId,
                  projectId,
                  operationId: lock.operationId,
                  secrets: [lockedSecret],
                })
              : Effect.void;
            const restored = yield* Effect.result(writeManifest(lock, lock.project.sandboxSecrets, keepReference));
            if (restored._tag === "Failure") {
              rollbackFailed = true;
              yield* Effect.logWarning("E2B environment deletion rollback failed", restored.failure);
            }
          }
          return yield* new ClientError({
            code: "SANDBOX_ENV_DELETE_FAILED",
            message: rollbackFailed ? "E2B environment deletion and rollback failed." : thrownMessage(error),
          });
        })));
      });

    const removeDaytona = Effect.fnUntraced(function* (
      authorId: string,
      projectId: string,
      project: SandboxEnvironment,
      envName: string,
    ) {
      const existingSecret = project.sandboxSecrets.find((secret) => secret.envName === envName);
      const sandbox = yield* daytonaSandbox(project.sandboxId);
      const remaining = Object.fromEntries(project.sandboxSecrets
        .filter((secret) => secret.envName !== envName)
        .map((secret) => [secret.envName, secret.secretName]));

      return yield* Effect.gen(function* () {
        yield* providerCall(() => sandbox.updateEnv({}, { unset: [envName] }));
        if (existingSecret) {
          yield* providerCall(() => sandbox.updateSecrets(remaining));
          yield* deleteDaytona(existingSecret.secretId).pipe(Effect.catchTag("SecretNotFound", () => Effect.void));
        }
        yield* runMutation(internal.projects.removeSandboxEnvironmentVariableInternal, { authorId, projectId, envName });
        return null;
      }).pipe(reportAs("SANDBOX_ENV_DELETE_FAILED", { all: true }));
    });

    const environment = (authorId: string, projectId: string) =>
      runQuery(internal.projects.getSandboxEnvironmentInternal, { authorId, projectId }).pipe(
        Effect.tap((project) => requireNativeProvider(project.sandboxProvider, "project environment variables")),
      );

    const importEntries = Effect.fn("SandboxEnvironmentUpdates.import")(function* (
      authorId: string,
      projectId: string,
      rawEntries: ReadonlyArray<EnvironmentEntry>,
    ) {
      if (rawEntries.length === 0 || rawEntries.length > MAX_ENV_IMPORT_COUNT) {
        return yield* new ClientError({
          code: "INVALID_BULK_SECRET_COUNT",
          message: `Import between 1 and ${MAX_ENV_IMPORT_COUNT} variables at a time.`,
        });
      }
      if (rawEntries.reduce((length, entry) => length + entry.value.length, 0) > MAX_BULK_ENV_VALUE_LENGTH) {
        return yield* new ClientError({
          code: "BULK_SECRET_VALUES_TOO_LARGE",
          message: "The pasted environment file is too large to import at once.",
        });
      }
      const entries = yield* Effect.forEach(rawEntries, validateEntry);
      if (new Set(entries.map((entry) => entry.envName)).size !== entries.length) {
        return yield* new ClientError({ code: "DUPLICATE_ENV_NAMES", message: "Each imported variable name must be unique." });
      }

      const project = yield* environment(authorId, projectId);
      return project.sandboxProvider === "e2b"
        ? yield* importE2B(authorId, projectId, entries)
        : yield* importDaytona(authorId, projectId, project, entries);
    });

    const remove = Effect.fn("SandboxEnvironmentUpdates.remove")(function* (
      authorId: string,
      projectId: string,
      envName: string,
    ) {
      const project = yield* environment(authorId, projectId);
      const exists = project.sandboxSecrets.some((secret) => secret.envName === envName)
        || project.sandboxEnvironmentVariables.some((variable) => variable.envName === envName);
      if (!exists) return null;
      return project.sandboxProvider === "e2b"
        ? yield* removeE2B(authorId, projectId, envName)
        : yield* removeDaytona(authorId, projectId, project, envName);
    });

    return SandboxEnvironmentUpdates.of({ import: importEntries, remove });
  }));
}
