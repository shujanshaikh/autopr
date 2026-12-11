import { Schema } from "effect";

export const DockFileInfo = Schema.Struct({
  path: Schema.String,
  type: Schema.Literals(["file", "directory", "symlink"]),
  size: Schema.Finite,
  modifiedAt: Schema.Finite,
});
export type DockFileInfo = typeof DockFileInfo.Type;

export const DockWorktreeRequest = Schema.Struct({
  repository: Schema.Struct({ fullName: Schema.String, cloneUrl: Schema.String }),
  path: Schema.String,
  baseBranch: Schema.String,
  featureBranch: Schema.String,
  pullRequest: Schema.optional(Schema.Struct({ url: Schema.String, branch: Schema.String, number: Schema.Int })),
  hadWork: Schema.Boolean,
});
export type DockWorktreeRequest = typeof DockWorktreeRequest.Type;

export const DockWorktree = Schema.Struct({
  headSha: Schema.String,
  upstreamBranch: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
});
export type DockWorktree = typeof DockWorktree.Type;

const Environment = Schema.Record(Schema.String, Schema.String);

export const DockOp = Schema.Union([
  Schema.Struct({ op: Schema.Literal("exec"), command: Schema.String, cwd: Schema.String, env: Environment, timeoutMs: Schema.Finite }),
  Schema.Struct({ op: Schema.Literal("spawn"), command: Schema.String, cwd: Schema.String, env: Environment }),
  Schema.Struct({ op: Schema.Literal("kill"), pid: Schema.Int, graceMs: Schema.Finite }),
  Schema.Struct({ op: Schema.Literal("stat"), paths: Schema.Array(Schema.String) }),
  Schema.Struct({ op: Schema.Literal("read"), path: Schema.String, offset: Schema.Finite, length: Schema.Finite }),
  Schema.Struct({ op: Schema.Literal("write"), path: Schema.String, append: Schema.Boolean, mode: Schema.optional(Schema.Int) }),
  Schema.Struct({ op: Schema.Literal("list"), path: Schema.String }),
  Schema.Struct({ op: Schema.Literal("remove"), path: Schema.String, recursive: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("mkdir"), path: Schema.String }),
  Schema.Struct({ op: Schema.Literal("prepareWorktree"), ...DockWorktreeRequest.fields }),
  Schema.Struct({ op: Schema.Literal("removeWorktree"), home: Schema.String }),
]).pipe(Schema.toTaggedUnion("op"));
export type DockOp = typeof DockOp.Type;
export type DockOpName = DockOp["op"];
export type DockRequest<Name extends DockOpName> = Extract<DockOp, { readonly op: Name }>;

const DockResults = {
  exec: Schema.Struct({ exitCode: Schema.NullOr(Schema.Int), timedOut: Schema.Boolean }),
  spawn: Schema.Struct({ pid: Schema.Int }),
  kill: Schema.Null,
  stat: Schema.Array(Schema.NullOr(DockFileInfo)),
  read: Schema.Struct({ size: Schema.Finite }),
  write: Schema.Null,
  list: Schema.Array(DockFileInfo),
  remove: Schema.Null,
  mkdir: Schema.Null,
  prepareWorktree: DockWorktree,
  removeWorktree: Schema.Struct({ removed: Schema.Boolean }),
} satisfies Record<DockOpName, Schema.Codec<unknown, unknown>>;
export type DockResult<Name extends DockOpName> = (typeof DockResults)[Name]["Type"];

export const DockOpFromJson = Schema.fromJsonString(DockOp);

export const dockResultFromJson = <Name extends DockOpName>(op: Name): Schema.Codec<DockResult<Name>, string> =>
  Schema.fromJsonString(DockResults[op] as unknown as Schema.Codec<DockResult<Name>, unknown>);
