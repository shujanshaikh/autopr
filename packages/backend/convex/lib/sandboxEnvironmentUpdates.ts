"use node";

import {
  isProjectEnvName,
  readSandboxEnvironment,
  readSandboxEnvironmentRevision,
  Sandboxes,
  type SandboxEnvironmentValues,
  type SandboxError,
  type SandboxSession,
  SANDBOX_HOME,
  writeSandboxEnvironment,
} from "@autopr/agent/sandbox";
import { Clock, Context, Effect, Layer } from "effect";

import { internal } from "../_generated/api";
import { type ActionContext, runMutation } from "./action";
import { ClientError, type ConvexFailure } from "./errors";
import { ENV_NAME_PATTERN, MAX_ENV_IMPORT_COUNT } from "./sandboxEnvironment";

const MAX_ENV_VALUE_BYTES = 64 * 1024;
const MAX_ENV_TOTAL_BYTES = 256 * 1024;

const byteLength = (value: string) => new TextEncoder().encode(value).length;
const environmentBytes = (entries: ReadonlyArray<readonly [string, string]>) =>
  entries.reduce((total, [name, value]) => total + byteLength(name) + byteLength(value), 0);
const tooLarge = () => new ClientError({
  code: "SANDBOX_ENVIRONMENT_TOO_LARGE",
  message: "A project's environment variables can hold at most 256 KiB in total.",
});

type EnvironmentEntry = { envName: string; value: string };

function onlyKnown(values: SandboxEnvironmentValues, names: ReadonlyArray<string>) {
  const known = new Set(names);
  return Object.fromEntries(Object.entries(values).filter(([name]) => known.has(name)));
}

function validateEntry(entry: EnvironmentEntry) {
  const envName = entry.envName.trim();
  if (!ENV_NAME_PATTERN.test(envName) || envName.length > 128) {
    return Effect.fail(new ClientError({
      code: "INVALID_ENV_NAME",
      message: "Variable names must start with a letter or underscore and contain only letters, numbers, and underscores.",
    }));
  }
  if (!isProjectEnvName(envName)) {
    return Effect.fail(new ClientError({
      code: "RESERVED_ENV_NAME",
      message: `${envName} is set by the sandbox itself and cannot be a project variable.`,
    }));
  }
  if (!entry.value || byteLength(entry.value) > MAX_ENV_VALUE_BYTES) {
    return Effect.fail(new ClientError({
      code: "INVALID_ENV_VALUE",
      message: "Environment values must be between 1 byte and 64 KiB.",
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
  sync(fromSandboxId: string, to: SandboxSession, revision: number, names: ReadonlyArray<string>): Effect.Effect<void, SandboxError>;
}>()("@autopr/backend/SandboxEnvironmentUpdates") {
  static readonly layer: Layer.Layer<SandboxEnvironmentUpdates, never, Sandboxes> =
    Layer.effect(SandboxEnvironmentUpdates, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;

    const session = (sandboxId: string) =>
      Effect.map(sandboxes.connect({ sandboxId }), ({ sandbox, sdk }): SandboxSession => ({ sandbox, sdk, workDir: SANDBOX_HOME }));

    const update = (
      authorId: string,
      projectId: string,
      change: (values: SandboxEnvironmentValues) => SandboxEnvironmentValues,
      record: Effect.Effect<null, ConvexFailure, ActionContext>,
    ) => {
      const lockArgs = { authorId, projectId, operationId: crypto.randomUUID() };
      return Effect.acquireUseRelease(
        runMutation(internal.projects.acquireSandboxEnvironmentUpdateInternal, lockArgs),
        Effect.fnUntraced(function* (project) {
          const machine = yield* session(project.sandboxId);
          const current = onlyKnown(yield* readSandboxEnvironment(machine), project.sandboxEnvironmentVariables.map((variable) => variable.envName));
          const values = change(current);
          const size = environmentBytes(Object.entries(values));
          if (size > MAX_ENV_TOTAL_BYTES && size > environmentBytes(Object.entries(current))) return yield* tooLarge();
          if (!(yield* runMutation(internal.projects.renewSandboxEnvironmentUpdateInternal, lockArgs))) {
            return yield* lockLost();
          }
          yield* writeSandboxEnvironment(machine, values);
          yield* record;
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
      if (environmentBytes(rawEntries.map((entry) => [entry.envName, entry.value])) > MAX_ENV_TOTAL_BYTES) {
        return yield* tooLarge();
      }
      const entries = yield* Effect.forEach(rawEntries, validateEntry);
      if (new Set(entries.map((entry) => entry.envName)).size !== entries.length) {
        return yield* new ClientError({ code: "DUPLICATE_ENV_NAMES", message: "Each imported variable name must be unique." });
      }
      const updatedAt = yield* Clock.currentTimeMillis;
      yield* update(
        authorId,
        projectId,
        (values) => ({ ...values, ...Object.fromEntries(entries.map((entry) => [entry.envName, entry.value])) }),
        runMutation(internal.projects.upsertSandboxEnvironmentVariablesInternal, {
          authorId,
          projectId,
          variables: entries.map(({ envName }) => ({ envName, updatedAt })),
        }),
      );
      return { importedCount: entries.length };
    });

    const remove = Effect.fn("SandboxEnvironmentUpdates.remove")(function* (
      authorId: string,
      projectId: string,
      envName: string,
    ) {
      yield* update(
        authorId,
        projectId,
        (values) => Object.fromEntries(Object.entries(values).filter(([name]) => name !== envName)),
        runMutation(internal.projects.removeSandboxEnvironmentVariableInternal, { authorId, projectId, envName }),
      );
      return null;
    });

    const sync = Effect.fn("SandboxEnvironmentUpdates.sync")(function* (
      fromSandboxId: string,
      to: SandboxSession,
      revision: number,
      names: ReadonlyArray<string>,
    ) {
      if ((yield* readSandboxEnvironmentRevision(to)) === revision) return;
      yield* writeSandboxEnvironment(to, onlyKnown(yield* readSandboxEnvironment(yield* session(fromSandboxId)), names), revision);
    });

    return SandboxEnvironmentUpdates.of({ import: importEntries, remove, sync });
  }));
}
