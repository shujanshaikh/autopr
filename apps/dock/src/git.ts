import { statfs } from "node:fs/promises";

import { type DockRepository, type DockWorktree, type DockWorktreeRequest, repositoryFullName } from "@autopr/shared/dock";
import { Config, Context, Effect, FileSystem, Layer, Option, Path, Semaphore } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import { type CommandFailed, runCommand } from "./commands";
import { DockFailure, platformFailure } from "./errors";
import { DockPaths, toNative } from "./paths";
import { Processes } from "./processes";

const GIT_TIMEOUT = "8 minutes";
const MIN_FREE_BYTES = 1024 ** 3;
const THREAD_BRANCH_PREFIX = "autopr/";

const failure = (message: string) => new DockFailure({ code: "failed", message });

const asFailure = (error: CommandFailed | PlatformError | DockFailure) => {
  if (error._tag === "DockFailure") return error;
  return error._tag === "PlatformError" ? platformFailure(error) : failure(error.message);
};

export const freeBytes = (path: string) => Effect.tryPromise({
  try: () => statfs(path),
  catch: () => failure("Could not read the free disk space on this device."),
}).pipe(Effect.map((space) => space.bavail * space.bsize));

export class Git extends Context.Service<Git, {
  readonly linkedRepositories: (folders: readonly string[]) => Effect.Effect<DockRepository[]>;
  readonly prepareWorktree: (request: DockWorktreeRequest, folders: readonly string[]) => Effect.Effect<DockWorktree, DockFailure>;
  readonly removeWorktree: (home: string) => Effect.Effect<{ readonly removed: boolean }, DockFailure>;
}>()("@autopr/dock/git/Git") {
  static readonly layer = Layer.effect(Git, Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const paths = yield* DockPaths;
    const processes = yield* Processes;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const ssh = yield* Config.String("GIT_SSH_COMMAND").pipe(Config.withDefault("ssh -o BatchMode=yes"));
    const env = { GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: ssh };
    const locks = new Map<string, Semaphore.Semaphore>();

    const git = (cwd: string, ...args: string[]) =>
      runCommand("git", args, { cwd, env, timeout: GIT_TIMEOUT }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const attempt = (cwd: string, ...args: string[]) => Effect.option(git(cwd, ...args));
    const exists = (file: string) => Effect.orElseSucceed(fs.exists(file), () => false);

    const inOrder = <A, E, R>(key: string, work: Effect.Effect<A, E, R>) => Effect.suspend(() => {
      const lock = locks.get(key) ?? Semaphore.makeUnsafe(1);
      locks.set(key, lock);
      return Semaphore.withPermit(lock, work);
    });

    const repositoryAt = Effect.fnUntraced(function* (folder: string): Effect.fn.Return<Option.Option<DockRepository>> {
      if (!(yield* exists(path.join(folder, ".git")))) return Option.none();
      const used = Option.flatMapNullishOr(yield* attempt(folder, "remote", "get-url", "origin"), repositoryFullName);
      const written = Option.isSome(used)
        ? used
        : Option.flatMapNullishOr(yield* attempt(folder, "config", "--get", "remote.origin.url"), repositoryFullName);
      return Option.map(written, (fullName) => ({ fullName, path: folder }));
    });

    const linkedRepositories = Effect.fn("Git.linkedRepositories")(function* (folders: readonly string[]) {
      const found = yield* Effect.forEach(folders, Effect.fnUntraced(function* (folder) {
        const own = yield* repositoryAt(folder);
        if (Option.isSome(own)) return [own.value];
        const entries = yield* Effect.orElseSucceed(fs.readDirectoryEntries(folder), () => []);
        const inside = yield* Effect.forEach(
          entries.filter((entry) => entry.type === "Directory"),
          (entry) => repositoryAt(path.join(folder, entry.name)),
          { concurrency: 8 },
        );
        return inside.flatMap(Option.toArray);
      }));
      return found.flat();
    });

    const managedClone = Effect.fnUntraced(function* ({ fullName, cloneUrl }: DockWorktreeRequest["repository"]) {
      const target = path.join(paths.repositories, ...fullName.toLowerCase().split("/"));
      if (Option.isSome(yield* repositoryAt(target))) return target;
      const discard = fs.remove(target, { recursive: true, force: true });
      yield* discard;
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      const clone = (url: string) => git(paths.repositories, "clone", "--no-checkout", "--", url, target).pipe(
        Effect.onError(() => Effect.ignore(discard)),
      );
      yield* clone(cloneUrl).pipe(Effect.catch((error) => clone(`git@github.com:${fullName}.git`).pipe(
        Effect.mapError(() => failure([
          `Could not clone ${fullName} on this device.`,
          "Sign in with \"gh auth login\" and \"gh auth setup-git\", or link a folder that has a clone with \"autopr dock dirs add <path>\".",
          error.message,
        ].join("\n"))),
      )));
      return target;
    });

    const requireFreeSpace = Effect.gen(function* () {
      yield* fs.makeDirectory(paths.worktrees, { recursive: true });
      if ((yield* freeBytes(paths.worktrees)) < MIN_FREE_BYTES) {
        return yield* failure("This device has less than 1 GB of free disk space, so it cannot add a worktree.");
      }
    });

    const fetchBranch = (clone: string, remote: string, branch: string, ref: string) =>
      git(clone, "fetch", "--no-tags", "--no-write-fetch-head", "--force", remote, `+refs/heads/${branch}:${ref}`);

    const startingPoint = Effect.fnUntraced(function* (clone: string, request: DockWorktreeRequest) {
      const { baseBranch, featureBranch, pullRequest, hadWork } = request;
      const base = { start: `refs/remotes/origin/${baseBranch}`, upstream: undefined, note: undefined };
      if (pullRequest) {
        const origin = repositoryFullName(pullRequest.url) === request.repository.fullName.toLowerCase();
        const ref = origin ? `refs/remotes/origin/${pullRequest.branch}` : `refs/remotes/autopr-pr-${pullRequest.number}/${pullRequest.branch}`;
        yield* fetchBranch(clone, origin ? "origin" : pullRequest.url, pullRequest.branch, ref);
        return { start: ref, upstream: origin ? `origin/${pullRequest.branch}` : undefined, note: undefined };
      }
      if (!hadWork) return base;
      if (!(yield* git(clone, "ls-remote", "--heads", "origin", `refs/heads/${featureBranch}`))) {
        return { ...base, note: `The branch ${featureBranch} was never pushed, so this worktree starts it again from ${baseBranch} without that work. Tell the user.` };
      }
      const ref = `refs/remotes/origin/${featureBranch}`;
      yield* fetchBranch(clone, "origin", featureBranch, ref);
      return {
        start: ref,
        upstream: `origin/${featureBranch}`,
        note: `The branch ${featureBranch} was restored from origin; changes that were never pushed are not in this worktree. Tell the user if that matters for this task.`,
      };
    });

    const checkedOutAt = Effect.fnUntraced(function* (clone: string, branch: string) {
      const listing = yield* git(clone, "worktree", "list", "--porcelain");
      return listing.split(/\r?\n\r?\n/).map((entry) => entry.split(/\r?\n/))
        .find((lines) => lines.includes(`branch refs/heads/${branch}`))?.[0]?.replace(/^worktree /, "");
    });

    const addWorktree = Effect.fnUntraced(function* (clone: string, target: string, request: DockWorktreeRequest) {
      const { baseBranch, featureBranch } = request;
      yield* fetchBranch(clone, "origin", baseBranch, `refs/remotes/origin/${baseBranch}`).pipe(
        Effect.mapError((error) => failure(`Could not fetch ${baseBranch} of ${request.repository.fullName} on this device.\n${error.message}`)),
      );
      const chosen = yield* startingPoint(clone, request);
      if (Option.isNone(yield* attempt(clone, "rev-parse", "--verify", "--quiet", `refs/heads/${featureBranch}`))) {
        yield* git(clone, "worktree", "add", "--force", "--no-track", "-b", featureBranch, target, chosen.start);
        if (chosen.upstream) yield* attempt(target, "branch", `--set-upstream-to=${chosen.upstream}`);
        return chosen.note;
      }
      const elsewhere = yield* checkedOutAt(clone, featureBranch);
      if (elsewhere && (yield* exists(elsewhere))) {
        return yield* failure(`The branch ${featureBranch} is already checked out in ${elsewhere} on this device. Switch that folder to another branch, then try again.`);
      }
      yield* git(clone, "worktree", "add", "--force", target, featureBranch);
      if (chosen.upstream) yield* attempt(target, "merge", "--ff-only", chosen.start);
      return undefined;
    });

    const openWorktree = Effect.fnUntraced(function* (clone: string, target: string, request: DockWorktreeRequest) {
      if (yield* exists(path.join(target, ".git"))) {
        const branch = yield* git(target, "branch", "--show-current");
        if (branch === request.featureBranch) return undefined;
        return yield* failure(`The worktree at ${request.path} is on ${branch || "no branch"}, not ${request.featureBranch}.`);
      }
      yield* requireFreeSpace;
      yield* fs.remove(target, { recursive: true, force: true });
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      return yield* addWorktree(clone, target, request).pipe(
        Effect.catchTag("CommandFailed", (error) => Effect.fail(failure(`Could not create the worktree on this device.\n${error.message}`))),
      );
    });

    const prepareWorktree = Effect.fn("Git.prepareWorktree")(function* (request: DockWorktreeRequest, folders: readonly string[]) {
      const target = toNative(request.path);
      const fullName = request.repository.fullName.toLowerCase();
      const linked = (yield* linkedRepositories(folders)).find((repository) => repository.fullName === fullName);
      const clone = linked?.path ?? (yield* inOrder(fullName, managedClone(request.repository)));
      const note = yield* inOrder(clone, openWorktree(clone, target, request));
      const upstream = yield* attempt(target, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}");
      return {
        headSha: yield* git(target, "rev-parse", "HEAD"),
        ...(Option.isSome(upstream) && upstream.value ? { upstreamBranch: upstream.value } : {}),
        ...(note ? { note } : {}),
      };
    }, Effect.mapError(asFailure));

    const hasUnsavedWork = Effect.fnUntraced(function* (worktree: string) {
      if (yield* git(worktree, "status", "--porcelain")) return true;
      return (yield* git(worktree, "rev-list", "--count", "HEAD", "--not", "--remotes")) !== "0";
    });

    const removeWorktree = Effect.fn("Git.removeWorktree")(function* (requested: string) {
      const home = toNative(requested);
      if (path.dirname(home) !== paths.worktrees || !path.basename(home).replace(/^\.+$/, "")) {
        return yield* new DockFailure({ code: "not_a_worktree", message: `${requested} is not one of this dock's worktrees.` });
      }
      if (!(yield* exists(home))) return { removed: true };
      const worktrees = yield* Effect.filter(
        (yield* fs.readDirectory(home)).map((name) => path.join(home, name)),
        (folder) => exists(path.join(folder, ".git")),
      );
      if ((yield* Effect.filter(worktrees, hasUnsavedWork)).length > 0) return { removed: false };
      yield* processes.stop(home);
      for (const worktree of worktrees) {
        const clone = yield* git(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir");
        const branch = yield* git(worktree, "branch", "--show-current");
        yield* inOrder(clone, Effect.gen(function* () {
          yield* git(clone, "worktree", "remove", "--force", worktree);
          if (branch.startsWith(THREAD_BRANCH_PREFIX)) yield* attempt(clone, "branch", "-D", branch);
        }));
      }
      yield* fs.remove(home, { recursive: true, force: true });
      return { removed: true };
    }, Effect.mapError(asFailure));

    return Git.of({ linkedRepositories, prepareWorktree, removeWorktree });
  }));
}
