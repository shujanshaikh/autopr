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
import { type ActionContext, runMutation, runQuery } from "./action";
import { decryptEnvironment, encryptEnvironment } from "./environmentCipher";
import { ClientError, type ConvexFailure } from "./errors";
import type { SandboxEnvironment } from "../projects";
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

type EnvironmentVariable = { envName: string; updatedAt: number };

export type EnvironmentUpdateFailure = ClientError | ConvexFailure | SandboxError;

export class SandboxEnvironmentUpdates extends Context.Service<SandboxEnvironmentUpdates, {
  import(
    authorId: string,
    projectId: string,
    entries: ReadonlyArray<EnvironmentEntry>,
  ): Effect.Effect<{ importedCount: number }, EnvironmentUpdateFailure, ActionContext>;
  remove(authorId: string, projectId: string, envName: string): Effect.Effect<null, EnvironmentUpdateFailure, ActionContext>;
  sync(authorId: string, projectId: string, to: SandboxSession): Effect.Effect<void, EnvironmentUpdateFailure, ActionContext>;
}>()("@autopr/backend/SandboxEnvironmentUpdates") {
  static readonly layer: Layer.Layer<SandboxEnvironmentUpdates, never, Sandboxes> =
    Layer.effect(SandboxEnvironmentUpdates, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;

    const legacyValues = (sandboxId: string) => sandboxes.connect({ sandboxId }).pipe(
      Effect.flatMap(({ sandbox, sdk }) => readSandboxEnvironment({ sandbox, sdk, workDir: SANDBOX_HOME })),
      Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeed({})),
    );

    const load: (authorId: string, projectId: string) => Effect.Effect<
      SandboxEnvironment & { values: SandboxEnvironmentValues },
      EnvironmentUpdateFailure,
      ActionContext
    > = Effect.fnUntraced(function* (authorId: string, projectId: string) {
      const stored = yield* runQuery(internal.projects.getSandboxEnvironmentInternal, { authorId, projectId });
      const names = stored.variables.map((variable) => variable.envName);
      if (stored.ciphertext) return { ...stored, values: onlyKnown(yield* decryptEnvironment(stored.ciphertext), names) };
      if (!stored.legacySandboxId) return { ...stored, values: {} };
      const values = onlyKnown(yield* legacyValues(stored.legacySandboxId), names);
      const migrated = yield* runMutation(internal.projects.writeSandboxEnvironmentInternal, {
        authorId,
        projectId,
        expectedRevision: stored.revision,
        ciphertext: yield* encryptEnvironment(values),
        variables: stored.variables,
        bumpRevision: false,
      });
      if (!migrated) return yield* load(authorId, projectId);
      return { ...stored, values };
    });

    const update = Effect.fnUntraced(function* (
      authorId: string,
      projectId: string,
      change: (values: SandboxEnvironmentValues, variables: ReadonlyArray<EnvironmentVariable>) => {
        values: SandboxEnvironmentValues;
        variables: Array<EnvironmentVariable>;
      },
    ) {
      const current = yield* load(authorId, projectId);
      const next = change(current.values, current.variables);
      const size = environmentBytes(Object.entries(next.values));
      if (size > MAX_ENV_TOTAL_BYTES && size > environmentBytes(Object.entries(current.values))) return yield* tooLarge();
      const written = yield* runMutation(internal.projects.writeSandboxEnvironmentInternal, {
        authorId,
        projectId,
        expectedRevision: current.revision,
        ciphertext: yield* encryptEnvironment(next.values),
        variables: next.variables.sort((left, right) => left.envName.localeCompare(right.envName)),
        bumpRevision: true,
      });
      if (!written) {
        return yield* new ClientError({
          code: "SANDBOX_ENVIRONMENT_UPDATE_IN_PROGRESS",
          message: "Another environment update finished first. Try again.",
        });
      }
    });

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
      const imported = new Set(entries.map((entry) => entry.envName));
      yield* update(authorId, projectId, (values, variables) => ({
        values: { ...values, ...Object.fromEntries(entries.map((entry) => [entry.envName, entry.value])) },
        variables: [
          ...variables.filter((variable) => !imported.has(variable.envName)),
          ...entries.map(({ envName }) => ({ envName, updatedAt })),
        ],
      }));
      return { importedCount: entries.length };
    });

    const remove = Effect.fn("SandboxEnvironmentUpdates.remove")(function* (
      authorId: string,
      projectId: string,
      envName: string,
    ) {
      yield* update(authorId, projectId, (values, variables) => ({
        values: Object.fromEntries(Object.entries(values).filter(([name]) => name !== envName)),
        variables: variables.filter((variable) => variable.envName !== envName),
      }));
      return null;
    });

    const sync = Effect.fn("SandboxEnvironmentUpdates.sync")(function* (
      authorId: string,
      projectId: string,
      to: SandboxSession,
    ) {
      const stored = yield* runQuery(internal.projects.getSandboxEnvironmentInternal, { authorId, projectId });
      if ((yield* readSandboxEnvironmentRevision(to)) === stored.revision) return;
      const { values, revision } = yield* load(authorId, projectId);
      yield* writeSandboxEnvironment(to, values, revision);
    });

    return SandboxEnvironmentUpdates.of({ import: importEntries, remove, sync });
  }));
}
