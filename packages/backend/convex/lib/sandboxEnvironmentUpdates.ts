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

export type EnvironmentScope = { projectId: string; threadId?: string };

type StoredEnvironment = { revision: number; variables: ReadonlyArray<EnvironmentVariable>; values: SandboxEnvironmentValues };

export type EnvironmentUpdateFailure = ClientError | ConvexFailure | SandboxError;

export class SandboxEnvironmentUpdates extends Context.Service<SandboxEnvironmentUpdates, {
  import(
    authorId: string,
    scope: EnvironmentScope,
    entries: ReadonlyArray<EnvironmentEntry>,
  ): Effect.Effect<{ importedCount: number }, EnvironmentUpdateFailure, ActionContext>;
  remove(authorId: string, scope: EnvironmentScope, envName: string): Effect.Effect<null, EnvironmentUpdateFailure, ActionContext>;
  reveal(authorId: string, projectId: string, envName: string): Effect.Effect<string, EnvironmentUpdateFailure, ActionContext>;
  sync(authorId: string, scope: EnvironmentScope, to: SandboxSession): Effect.Effect<void, EnvironmentUpdateFailure, ActionContext>;
}>()("@autopr/backend/SandboxEnvironmentUpdates") {
  static readonly layer: Layer.Layer<SandboxEnvironmentUpdates, never, Sandboxes> =
    Layer.effect(SandboxEnvironmentUpdates, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;

    const legacyValues = (sandboxId: string) => sandboxes.connect({ sandboxId }).pipe(
      Effect.flatMap(({ sandbox, sdk }) => readSandboxEnvironment({ sandbox, sdk, workDir: SANDBOX_HOME })),
      Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeed({})),
    );

    const loadProject: (authorId: string, projectId: string) => Effect.Effect<
      StoredEnvironment,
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
      if (!migrated) return yield* loadProject(authorId, projectId);
      return { ...stored, values };
    });

    const loadThread = Effect.fnUntraced(function* (authorId: string, projectId: string, threadId: string) {
      const stored = yield* runQuery(internal.projects.getThreadEnvironmentInternal, { authorId, projectId, threadId });
      const names = stored.variables.map((variable) => variable.envName);
      return { ...stored, values: stored.ciphertext ? onlyKnown(yield* decryptEnvironment(stored.ciphertext), names) : {} };
    });

    const load = (authorId: string, scope: EnvironmentScope) =>
      scope.threadId ? loadThread(authorId, scope.projectId, scope.threadId) : loadProject(authorId, scope.projectId);

    const update = Effect.fnUntraced(function* (
      authorId: string,
      scope: EnvironmentScope,
      change: (values: SandboxEnvironmentValues, variables: ReadonlyArray<EnvironmentVariable>) => {
        values: SandboxEnvironmentValues;
        variables: Array<EnvironmentVariable>;
      },
    ) {
      const current = yield* load(authorId, scope);
      const next = change(current.values, current.variables);
      const size = environmentBytes(Object.entries(next.values));
      if (size > MAX_ENV_TOTAL_BYTES && size > environmentBytes(Object.entries(current.values))) return yield* tooLarge();
      const write = {
        authorId,
        expectedRevision: current.revision,
        ciphertext: yield* encryptEnvironment(next.values),
        variables: next.variables.sort((left, right) => left.envName.localeCompare(right.envName)),
      };
      const written = scope.threadId
        ? yield* runMutation(internal.projects.writeThreadEnvironmentInternal, { ...write, projectId: scope.projectId, threadId: scope.threadId })
        : yield* runMutation(internal.projects.writeSandboxEnvironmentInternal, { ...write, projectId: scope.projectId, bumpRevision: true });
      if (!written) {
        return yield* new ClientError({
          code: "SANDBOX_ENVIRONMENT_UPDATE_IN_PROGRESS",
          message: "Another environment update finished first. Try again.",
        });
      }
    });

    const importEntries = Effect.fn("SandboxEnvironmentUpdates.import")(function* (
      authorId: string,
      scope: EnvironmentScope,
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
      yield* update(authorId, scope, (values, variables) => ({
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
      scope: EnvironmentScope,
      envName: string,
    ) {
      yield* update(authorId, scope, (values, variables) => ({
        values: Object.fromEntries(Object.entries(values).filter(([name]) => name !== envName)),
        variables: variables.filter((variable) => variable.envName !== envName),
      }));
      return null;
    });

    const reveal = Effect.fn("SandboxEnvironmentUpdates.reveal")(function* (
      authorId: string,
      projectId: string,
      envName: string,
    ) {
      const value = (yield* loadProject(authorId, projectId)).values[envName];
      if (value === undefined) return yield* new ClientError({ code: "ENV_VARIABLE_NOT_FOUND", message: `${envName} is not set.` });
      return value;
    });

    const opened = (stored: { variables: ReadonlyArray<EnvironmentVariable>; ciphertext?: string }) => stored.ciphertext
      ? Effect.map(decryptEnvironment(stored.ciphertext), (values) => onlyKnown(values, stored.variables.map((variable) => variable.envName)))
      : Effect.succeed({});

    const sync = Effect.fn("SandboxEnvironmentUpdates.sync")(function* (
      authorId: string,
      scope: EnvironmentScope,
      to: SandboxSession,
    ) {
      const read = runQuery(internal.projects.getMachineEnvironmentInternal, { authorId, ...scope });
      let snapshot = yield* read;
      if (snapshot.project.legacySandboxId) {
        yield* loadProject(authorId, scope.projectId);
        snapshot = yield* read;
      }
      const thread = snapshot.thread ?? { revision: 0, variables: [] };
      const revision = snapshot.project.revision + thread.revision;
      if ((yield* readSandboxEnvironmentRevision(to)) === revision) return;
      const values = { ...(yield* opened(snapshot.project)), ...(yield* opened(thread)) };
      yield* writeSandboxEnvironment(to, values, revision);
    });

    return SandboxEnvironmentUpdates.of({ import: importEntries, remove, reveal, sync });
  }));
}
