import { createHash } from "node:crypto";

import { DRIVE_SANDBOX_DIR, DRIVE_SCOPES, type DriveScope } from "@autopr/shared/drive";
import { Effect, Option, Schema } from "effect";

import type { SandboxSession } from "./sandbox/handle";
import { sdkCall } from "./sandbox/sdk-attach";
import { shellQuote } from "./sandbox/shell";

const STATE_FILE = `${DRIVE_SANDBOX_DIR}/.state.json`;
const LIST_SEPARATOR = "--autopr-drive-hashes--";

export class DriveSyncError extends Schema.TaggedError<DriveSyncError>()("DriveSyncError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface DriveFileRef {
  readonly scope: DriveScope;
  readonly path: string;
}

export interface DriveMountFile extends DriveFileRef {
  readonly key: string;
  readonly load: Effect.Effect<Uint8Array, DriveSyncError>;
}

export interface DriveMount {
  readonly files: ReadonlyArray<DriveMountFile>;
  readonly usedBytes: number;
  readonly quotaBytes: number;
}

export interface DriveUpsert extends DriveFileRef {
  readonly baseKey?: string;
  readonly sha256: string;
  readonly size: number;
  readonly read: Effect.Effect<Uint8Array, DriveSyncError>;
}

export interface DriveChanges {
  readonly upserts: ReadonlyArray<DriveUpsert>;
  readonly deletes: ReadonlyArray<DriveFileRef & { readonly baseKey: string }>;
}

export interface MountedDrive {
  readonly mount: DriveMount;
  readonly changes: Effect.Effect<DriveChanges, DriveSyncError>;
  readonly saved: (files: ReadonlyArray<DriveFileRef & { readonly key: string; readonly sha256: string }>, deletes: ReadonlyArray<DriveFileRef>) => Effect.Effect<void, DriveSyncError>;
}

type FileState = { readonly key: string; readonly sha256: string };
type LocalFile = { readonly sha256: string; readonly size: number };

const StateJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Struct({ key: Schema.String, sha256: Schema.String })));
const decodeState = Schema.decodeUnknownOption(StateJson);

const refId = ({ scope, path }: DriveFileRef) => `${scope}/${path}`;

function refOf(id: string): DriveFileRef | undefined {
  const slash = id.indexOf("/");
  const scope = DRIVE_SCOPES.find((candidate) => candidate === id.slice(0, slash));
  const path = id.slice(slash + 1);
  return scope && path && !path.split("/").includes("..") ? { scope, path } : undefined;
}

export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const failure = (message: string) => (cause: unknown) => new DriveSyncError({ message, cause });

const runScript = Effect.fnUntraced(function* (session: SandboxSession, script: string, action: string) {
  const result = yield* sdkCall(session.sandbox.id, () => session.sdk.run(script, {
    cwd: session.workDir,
    timeoutMs: 60_000,
    maxOutputBytes: 8 * 1024 * 1024,
  })).pipe(Effect.mapError(failure(`Could not ${action}.`)));
  if (result.timedOut || result.exitCode !== 0) {
    return yield* new DriveSyncError({ message: `Could not ${action}: ${result.stderr || result.output || "unknown error"}` });
  }
  return result.stdout;
});

const LIST_SCRIPT = [
  `cd ${DRIVE_SANDBOX_DIR} || exit 1`,
  `find ${DRIVE_SCOPES.join(" ")} -type f -printf '%s\\t%p\\n' 2>/dev/null`,
  `echo ${LIST_SEPARATOR}`,
  `find ${DRIVE_SCOPES.join(" ")} -type f -print0 2>/dev/null | xargs -0 -r sha256sum --`,
].join("\n");

export function parseDriveListing(stdout: string): Map<string, LocalFile> {
  const [sizes = "", hashes = ""] = stdout.split(`${LIST_SEPARATOR}\n`);
  const sizeById = new Map(sizes.split("\n").flatMap((line) => {
    const tab = line.indexOf("\t");
    return tab > 0 ? [[line.slice(tab + 1), Number(line.slice(0, tab))] as const] : [];
  }));
  const files = new Map<string, LocalFile>();
  for (const line of hashes.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    const size = match ? sizeById.get(match[2]!) : undefined;
    if (match && size !== undefined && refOf(match[2]!)) files.set(match[2]!, { sha256: match[1]!, size });
  }
  return files;
}

const listLocal = (session: SandboxSession) =>
  Effect.map(runScript(session, LIST_SCRIPT, "list Drive files"), parseDriveListing);

const PREPARE_SCRIPT = [
  ...DRIVE_SCOPES.map((scope) => `mkdir -p ${DRIVE_SANDBOX_DIR}/${scope}`),
  `[ -e ${DRIVE_SANDBOX_DIR}/.gitignore ] || printf '*\\n' > ${DRIVE_SANDBOX_DIR}/.gitignore`,
  `cat ${STATE_FILE} 2>/dev/null || true`,
].join("\n");

const sandboxPath = (session: SandboxSession, relative: string) => `${session.workDir.replace(/\/+$/, "")}/${relative}`;
const absolutePath = (session: SandboxSession, id: string) => sandboxPath(session, `${DRIVE_SANDBOX_DIR}/${id}`);

const writeState = (session: SandboxSession, state: ReadonlyMap<string, FileState>) =>
  sdkCall(session.sandbox.id, () =>
    session.sdk.files.write(sandboxPath(session, STATE_FILE), JSON.stringify(Object.fromEntries(state))),
  ).pipe(Effect.mapError(failure("Could not record the Drive state.")));

export const mountDrive = Effect.fn("mountDrive")(function* (session: SandboxSession, mount: DriveMount) {
  const savedState = Option.match(decodeState(yield* runScript(session, PREPARE_SCRIPT, "prepare Drive")), {
    onNone: () => new Map<string, FileState>(),
    onSome: (value) => new Map(Object.entries(value)),
  });
  const local = yield* listLocal(session);
  const remote = new Map(mount.files.flatMap((file) => refOf(refId(file)) ? [[refId(file), file] as const] : []));
  const state = new Map<string, FileState>();
  const stale: Array<readonly [string, DriveMountFile]> = [];
  for (const [id, file] of remote) {
    const saved = savedState.get(id);
    if (saved && saved.key === file.key && local.get(id)?.sha256 === saved.sha256) state.set(id, saved);
    else stale.push([id, file]);
  }
  const removed = [...local.keys()].filter((id) => !remote.has(id));

  const directories = new Set(stale.map(([id]) => absolutePath(session, id).replace(/\/[^/]+$/, "")));
  const cleanup = [
    ...removed.map((id) => `rm -f -- ${shellQuote(absolutePath(session, id))}`),
    ...[...directories].map((directory) => `mkdir -p -- ${shellQuote(directory)}`),
    ...DRIVE_SCOPES.map((scope) => `find ${DRIVE_SANDBOX_DIR}/${scope} -mindepth 1 -type d -empty -delete 2>/dev/null || true`),
  ];
  if (removed.length > 0 || directories.size > 0) yield* runScript(session, cleanup.join("\n"), "update Drive files");

  yield* Effect.forEach(stale, ([id, file]) => Effect.gen(function* () {
    const bytes = yield* file.load;
    yield* sdkCall(session.sandbox.id, () => session.sdk.files.write(absolutePath(session, id), bytes))
      .pipe(Effect.mapError(failure(`Could not write ${id} from Drive.`)));
    state.set(id, { key: file.key, sha256: sha256Hex(bytes) });
  }), { concurrency: 4, discard: true });
  yield* writeState(session, state);

  const mounted: MountedDrive = {
    mount,
    changes: Effect.map(listLocal(session), (files) => ({
      upserts: [...files].flatMap(([id, file]) => {
        const ref = refOf(id);
        const saved = state.get(id);
        if (!ref || saved?.sha256 === file.sha256) return [];
        return [{
          ...ref,
          ...file,
          ...(saved ? { baseKey: saved.key } : {}),
          read: sdkCall(session.sandbox.id, () => session.sdk.files.read(absolutePath(session, id), { as: "bytes" }))
            .pipe(Effect.mapError(failure(`Could not read ${id} for Drive.`))),
        }];
      }),
      deletes: [...state].flatMap(([id, saved]) => files.has(id) ? [] : [{ ...refOf(id)!, baseKey: saved.key }]),
    })),
    saved: (files, deletes) => Effect.suspend(() => {
      for (const file of files) state.set(refId(file), { key: file.key, sha256: file.sha256 });
      for (const file of deletes) state.delete(refId(file));
      return writeState(session, state);
    }),
  };
  return mounted;
});
