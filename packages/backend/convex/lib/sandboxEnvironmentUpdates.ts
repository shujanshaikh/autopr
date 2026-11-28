"use node";

import {
  readSandboxEnvironment,
  Sandboxes,
  type SandboxEnvironmentValues,
  type SandboxError,
  type SandboxSession,
  SANDBOX_HOME,
  writeSandboxEnvironment,
} from "@autopr/agent/sandbox";
import { Clock, Context, Effect, Layer } from "effect";

import { internal } from "../_generated/api";
import type { SandboxEnvironment } from "../projects";
import { type ActionContext, runMutation } from "./action";
import { ClientError, type ConvexFailure } from "./errors";
import { ENV_NAME_PATTERN, MAX_ENV_IMPORT_COUNT } from "./sandboxEnvironment";

const MAX_ENV_VALUE_LENGTH = 64 * 1024;
const MAX_BULK_ENV_VALUE_LENGTH = 512 * 1024;

type EnvironmentEntry = { envName: string; value: string };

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

const lockLost = () => new ClientError({ code: "SANDBOX_ENVIRONMENT_UPDATE_LOCK_LOST" });

export type EnvironmentUpdateFailure = ClientError | ConvexFailure | SandboxError;

export class SandboxEnvironmentUpdates extends Context.Service<SandboxEnvironmentUpdates, {
  import(
    authorId: string,
    projectId: string,
    entries: ReadonlyArray<EnvironmentEntry>,
  ): Effect.Effect<{ importedCount: number }, EnvironmentUpdateFailure, ActionContext>;
  remove(authorId: string, projectId: string, envName: string): Effect.Effect<null, EnvironmentUpdateFailure, ActionContext>;
  copy(fromSandboxId: string, to: SandboxSession): Effect.Effect<void, SandboxError>;
}>()("@autopr/backend/SandboxEnvironmentUpdates") {
  static readonly layer: Layer.Layer<SandboxEnvironmentUpdates, never, Sandboxes> =
    Layer.effect(SandboxEnvironmentUpdates, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;

    const session = (sandboxId: string) =>
      Effect.map(sandboxes.connect({ sandboxId }), ({ sandbox, sdk }): SandboxSession => ({ sandbox, sdk, workDir: SANDBOX_HOME }));

    const update = <A>(
      authorId: string,
      projectId: string,
      change: (values: SandboxEnvironmentValues, project: SandboxEnvironment) => {
        values: SandboxEnvironmentValues;
        record: Effect.Effect<A, ConvexFailure, ActionContext>;
      },
    ) => {
      const lockArgs = { authorId, projectId, operationId: crypto.randomUUID() };
      return Effect.acquireUseRelease(
        runMutation(internal.projects.acquireSandboxEnvironmentUpdateInternal, lockArgs),
        Effect.fnUntraced(function* (project) {
          const machine = yield* session(project.sandboxId);
          const next = change(yield* readSandboxEnvironment(machine), project);
          if (!(yield* runMutation(internal.projects.renewSandboxEnvironmentUpdateInternal, lockArgs))) {
            return yield* lockLost();
          }
          yield* writeSandboxEnvironment(machine, next.values);
          const result = yield* next.record;
          yield* Effect.forEach(project.threadSandboxIds, (sandboxId) =>
            session(sandboxId).pipe(
              Effect.flatMap((thread) => writeSandboxEnvironment(thread, next.values)),
              Effect.catch((error) => Effect.logWarning("Could not update a thread machine's environment", sandboxId, error)),
            ), { concurrency: 4, discard: true });
          return result;
        }),
        () => runMutation(internal.projects.releaseSandboxEnvironmentUpdateInternal, lockArgs).pipe(
          Effect.catch((error) => Effect.logWarning("Failed to release the sandbox environment lock", error)),
        ),
      );
    };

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
      const updatedAt = yield* Clock.currentTimeMillis;
      return yield* update(authorId, projectId, (values) => ({
        values: { ...values, ...Object.fromEntries(entries.map((entry) => [entry.envName, entry.value])) },
        record: runMutation(internal.projects.upsertSandboxEnvironmentVariablesInternal, {
          authorId,
          projectId,
          variables: entries.map(({ envName }) => ({ envName, updatedAt })),
        }).pipe(Effect.as({ importedCount: entries.length })),
      }));
    });

    const remove = Effect.fn("SandboxEnvironmentUpdates.remove")(function* (
      authorId: string,
      projectId: string,
      envName: string,
    ) {
      return yield* update(authorId, projectId, (values) => ({
        values: Object.fromEntries(Object.entries(values).filter(([name]) => name !== envName)),
        record: runMutation(internal.projects.removeSandboxEnvironmentVariableInternal, { authorId, projectId, envName }),
      }));
    });

    const copy = Effect.fn("SandboxEnvironmentUpdates.copy")(function* (fromSandboxId: string, to: SandboxSession) {
      const values = yield* readSandboxEnvironment(yield* session(fromSandboxId));
      if (Object.keys(values).length > 0) yield* writeSandboxEnvironment(to, values);
    });

    return SandboxEnvironmentUpdates.of({ import: importEntries, remove, copy });
  }));
}
