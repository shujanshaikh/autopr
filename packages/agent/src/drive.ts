import { createHash } from "node:crypto";

import type { PilotRole } from "@autopr/shared/pilot";
import { BASE_DRIVE_SCOPES, DRIVE_SANDBOX_DIR, DRIVE_SCOPES, type DriveScope } from "@autopr/shared/drive";
import { Effect, Option, Schema } from "effect";

import type { SandboxSession } from "./sandbox/handle";
import { sdkCall } from "./sandbox/sdk-attach";
import { shellQuote } from "./sandbox/shell";

const LIST_SEPARATOR = "--autopr-drive-hashes--";
const OUTPUT_LIMIT = 8 * 1024 * 1024;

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
  readonly root: string;
  readonly files: ReadonlyArray<DriveMountFile>;
  readonly usedBytes: number;
  readonly quotaBytes: number;
  readonly pilotRole?: PilotRole;
}

export const mountScopes = (mount: Pick<DriveMount, "pilotRole">): ReadonlyArray<DriveScope> =>
  mount.pilotRole ? DRIVE_SCOPES : BASE_DRIVE_SCOPES;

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

const runScript = Effect.fnUntraced(function* (session: SandboxSession, script: string, action: string, maxOutputBytes = OUTPUT_LIMIT) {
  const result = yield* sdkCall(session.sandbox.id, () => session.sdk.run(script, {
    cwd: session.workDir,
    timeoutMs: 60_000,
    maxOutputBytes,
  })).pipe(Effect.mapError(failure(`Could not ${action}.`)));
  if (result.timedOut || result.exitCode !== 0) {
    return yield* new DriveSyncError({ message: `Could not ${action}: ${result.stderr || result.output || "unknown error"}` });
  }
  return result.stdout;
});

const listScript = (root: string, scopes: ReadonlyArray<DriveScope>) => [
  `cd ${shellQuote(root)} || exit 1`,
  `find ${scopes.join(" ")} -type f -printf '%s\\t%p\\n' 2>/dev/null`,
  `echo ${LIST_SEPARATOR}`,
  `find ${scopes.join(" ")} -type f -print0 2>/dev/null | xargs -0 -r sha256sum --`,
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

const stateFile = (root: string) => `${root}/.state.json`;

const prepareScript = (root: string, scopes: ReadonlyArray<DriveScope>) => [
  ...DRIVE_SCOPES.map((scope) => scopes.includes(scope)
    ? `mkdir -p ${shellQuote(`${root}/${scope}`)}`
    : `rm -rf -- ${shellQuote(`${root}/${scope}`)}`),
  `[ -e ${DRIVE_SANDBOX_DIR}/.gitignore ] || printf '*\\n' > ${DRIVE_SANDBOX_DIR}/.gitignore`,
  `[ -e ${shellQuote(stateFile(root))} ] || printf '{}' > ${shellQuote(stateFile(root))}`,
  `head -c ${OUTPUT_LIMIT} ${shellQuote(stateFile(root))} 2>/dev/null | tr '\\n' '\\r'`,
  "echo",
  listScript(root, scopes),
].join("\n");

const sandboxPath = (session: SandboxSession, relative: string) => `${session.workDir.replace(/\/+$/, "")}/${relative}`;

const writeDriveState = (session: SandboxSession, root: string, state: ReadonlyMap<string, FileState>) =>
  sdkCall(session.sandbox.id, () =>
    session.sdk.files.write(sandboxPath(session, stateFile(root)), JSON.stringify(Object.fromEntries(state))),
  ).pipe(Effect.mapError(failure("Could not record the Drive state.")));

const listDrive = (session: SandboxSession, mount: DriveMount) =>
  Effect.map(runScript(session, listScript(mount.root, mountScopes(mount)), "list Drive files"), parseDriveListing);

function attachedDrive(session: SandboxSession, mount: DriveMount, state: Map<string, FileState>): MountedDrive {
  const absolutePath = (id: string) => sandboxPath(session, `${mount.root}/${id}`);
  return {
    mount,
    changes: Effect.map(listDrive(session, mount), (files) => ({
      upserts: [...files].flatMap(([id, file]) => {
        const ref = refOf(id);
        const saved = state.get(id);
        if (!ref || saved?.sha256 === file.sha256) return [];
        return [{
          ...ref,
          ...file,
          ...(saved ? { baseKey: saved.key } : {}),
          read: sdkCall(session.sandbox.id, () => session.sdk.files.read(absolutePath(id), { as: "bytes" }))
            .pipe(Effect.mapError(failure(`Could not read ${id} for Drive.`))),
        }];
      }),
      deletes: [...state].flatMap(([id, saved]) => files.has(id) ? [] : [{ ...refOf(id)!, baseKey: saved.key }]),
    })),
    saved: (files, deletes) => Effect.suspend(() => {
      for (const file of files) state.set(refId(file), { key: file.key, sha256: file.sha256 });
      for (const file of deletes) state.delete(refId(file));
      return writeDriveState(session, mount.root, state);
    }),
  };
}

export const attachDrive = Effect.fn("attachDrive")(function* (session: SandboxSession, mount: DriveMount) {
  const saved = decodeState(yield* runScript(session, `cat ${shellQuote(stateFile(mount.root))} 2>/dev/null || true`, "read the Drive state"));
  return attachedDrive(session, mount, Option.match(saved, {
    onNone: () => new Map<string, FileState>(),
    onSome: (value) => new Map(Object.entries(value)),
  }));
});

function folders(id: string) {
  const segments = id.split("/");
  return segments.slice(1).map((_, index) => segments.slice(0, index + 1).join("/"));
}

export const mountDrive = Effect.fn("mountDrive")(function* (session: SandboxSession, mount: DriveMount) {
  const { root } = mount;
  const scopes = mountScopes(mount);
  const absolutePath = (id: string) => sandboxPath(session, `${root}/${id}`);
  const prepared = yield* runScript(session, prepareScript(root, scopes), "prepare Drive", 2 * OUTPUT_LIMIT);
  const stateEnd = prepared.indexOf("\n");
  const decoded = decodeState(prepared.slice(0, stateEnd));
  const savedState = new Map<string, FileState>(Object.entries(Option.getOrElse(decoded, () => ({}))));
  const local = parseDriveListing(prepared.slice(stateEnd + 1));
  const remote = new Map(mount.files.flatMap((file) =>
    scopes.includes(file.scope) && refOf(refId(file)) ? [[refId(file), file] as const] : []));
  const state = new Map<string, FileState>();
  const stale: Array<readonly [string, DriveMountFile]> = [];
  for (const [id, file] of remote) {
    const saved = savedState.get(id);
    if (saved && saved.key === file.key && local.has(id)) state.set(id, saved);
    else stale.push([id, file]);
  }
  const remoteFolders = new Set([...remote.keys()].flatMap(folders));
  const unsaved = (id: string) => Option.isSome(decoded) && !savedState.has(id)
    && !remoteFolders.has(id) && !folders(id).some((folder) => remote.has(folder));
  const removed = [...local.keys()].filter((id) => !remote.has(id) && !unsaved(id));

  const directories = new Set(stale.map(([id]) => absolutePath(id).replace(/\/[^/]+$/, "")));
  const cleanup = [
    ...removed.map((id) => `rm -f -- ${shellQuote(absolutePath(id))}`),
    ...[...directories].map((directory) => `mkdir -p -- ${shellQuote(directory)}`),
    ...scopes.map((scope) => `find ${shellQuote(`${root}/${scope}`)} -mindepth 1 -type d -empty -delete 2>/dev/null || true`),
  ];
  if (removed.length > 0 || directories.size > 0) yield* runScript(session, cleanup.join("\n"), "update Drive files");

  const restoring = stale.some(([id, file]) => savedState.get(id)?.key === file.key);
  if (restoring) yield* writeDriveState(session, root, state);
  yield* Effect.forEach(stale, ([id, file]) => Effect.gen(function* () {
    const bytes = yield* file.load;
    yield* sdkCall(session.sandbox.id, () => session.sdk.files.write(absolutePath(id), bytes))
      .pipe(Effect.mapError(failure(`Could not write ${id} from Drive.`)));
    state.set(id, { key: file.key, sha256: sha256Hex(bytes) });
  }), { concurrency: 4, discard: true });
  if (stale.length > 0 || state.size !== savedState.size) yield* writeDriveState(session, root, state);

  return attachedDrive(session, mount, state);
});
