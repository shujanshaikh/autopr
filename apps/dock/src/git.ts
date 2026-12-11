import { statfs } from "node:fs/promises";

import { type DockRepository, type DockWorktree, type DockWorktreeRequest, repositoryFullName } from "@autopr/shared/dock";
import { turnSnapshotRefPrefix } from "@autopr/shared/thread-diff";
import { Config, Context, Effect, FileSystem, Layer, Option, Path, Semaphore } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import { type CommandFailed, runCommand } from "./commands";
import { DockFailure, platformFailure } from "./errors";
import { DockPaths, fromNative, toNative } from "./paths";
import { Processes } from "./processes";

const GIT_TIMEOUT = "8 minutes";
const MIN_FREE_BYTES = 1024 ** 3;
const THREAD_BRANCH_PREFIX = "autopr/";
const OPENSSH = /^(?:"[^"]*[\\/]|'[^']*[\\/]|[^\s"']*[\\/])?["']?ssh(?:\.exe)?["']?(?:\s|$)/i;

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
    const chosenSshCommand = yield* Config.option(Config.String("GIT_SSH_COMMAND"));
    const chosenSsh = yield* Config.option(Config.String("GIT_SSH"));
    const locks = new Map<string, Semaphore.Semaphore>();
    let known: DockRepository[] = [];

    const gitWith = (env: Record<string, string>, cwd: string, args: readonly string[]) => runCommand("git", args, {
      cwd,
      env: { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "false", SSH_ASKPASS: "", ...env },
      timeout: GIT_TIMEOUT,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const git = (cwd: string, ...args: string[]) => gitWith({}, cwd, args);
    const attempt = (cwd: string, ...args: string[]) => Effect.option(git(cwd, ...args));
    const exists = (file: string) => Effect.orElseSucceed(fs.exists(file), () => false);

    const sshCommand = Effect.fnUntraced(function* (cwd: string) {
      if (Option.isSome(chosenSshCommand)) return chosenSshCommand.value;
      const configured = yield* attempt(cwd, "config", "--get", "core.sshCommand");
      if (Option.isNone(configured)) return Option.isSome(chosenSsh) ? undefined : "ssh -o BatchMode=yes";
      return OPENSSH.test(configured.value) ? `${configured.value} -o BatchMode=yes` : undefined;
    });
    const gitOnline = (cwd: string, ...args: string[]) => Effect.flatMap(sshCommand(cwd), (command) =>
      gitWith(command ? { GIT_SSH_COMMAND: command } : {}, cwd, args));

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
      known = found.flat();
      return known;
    });

    const linkedClone = Effect.fnUntraced(function* (fullName: string, folders: readonly string[]) {
      const matches = (repository: DockRepository) => repository.fullName === fullName;
      const before = known.find(matches);
      if (before && Option.exists(yield* repositoryAt(before.path), matches)) return before.path;
      return (yield* linkedRepositories(folders)).find(matches)?.path;
    });

    const managedClone = Effect.fnUntraced(function* ({ fullName, cloneUrl }: DockWorktreeRequest["repository"]) {
      const target = path.join(paths.repositories, ...fullName.toLowerCase().split("/"));
      if (Option.isSome(yield* repositoryAt(target))) return target;
      const discard = fs.remove(target, { recursive: true, force: true });
      yield* discard;
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      const clone = (url: string) => gitOnline(paths.repositories, "clone", "--no-checkout", "--origin", "origin", "--", url, target).pipe(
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

    const fetchRef = (clone: string, remote: string, source: string, ref: string) =>
      gitOnline(clone, "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", "--force", remote, `+${source}:${ref}`);
    const fetchBranch = (clone: string, branch: string) => fetchRef(clone, "origin", `refs/heads/${branch}`, `refs/remotes/origin/${branch}`);

    const startingPoint = Effect.fnUntraced(function* (clone: string, request: DockWorktreeRequest) {
      const { baseBranch, featureBranch, pullRequest, hadWork } = request;
      const base = { start: `refs/remotes/origin/${baseBranch}`, upstream: undefined, note: undefined };
      if (pullRequest) {
        const { branch, number, url } = pullRequest;
        if (repositoryFullName(url) === request.repository.fullName.toLowerCase()) {
          yield* fetchBranch(clone, branch);
          return { start: `refs/remotes/origin/${branch}`, upstream: `origin/${branch}`, note: undefined };
        }
        const ref = `refs/remotes/autopr-pr-${number}/${branch}`;
        yield* fetchRef(clone, url, `refs/heads/${branch}`, ref).pipe(
          Effect.catch((error) => Effect.mapError(fetchRef(clone, "origin", `refs/pull/${number}/head`, ref), () => error)),
        );
        return { start: ref, upstream: undefined, note: undefined };
      }
      if (!hadWork) return base;
      if (!(yield* gitOnline(clone, "ls-remote", "--heads", "origin", `refs/heads/${featureBranch}`))) {
        return { ...base, note: `The branch ${featureBranch} was never pushed, so this worktree starts it again from ${baseBranch} without that work. Tell the user.` };
      }
      yield* fetchBranch(clone, featureBranch);
      return {
        start: `refs/remotes/origin/${featureBranch}`,
        upstream: `origin/${featureBranch}`,
        note: `The branch ${featureBranch} was restored from origin; changes that were never pushed are not in this worktree. Tell the user if that matters for this task.`,
      };
    });

    const checkedOutAt = Effect.fnUntraced(function* (clone: string, branch: string) {
      const listing = yield* git(clone, "worktree", "list", "--porcelain");
      return listing.split(/\r?\n\r?\n/).map((entry) => entry.split(/\r?\n/))
        .find((lines) => lines.includes(`branch refs/heads/${branch}`))?.[0]?.replace(/^worktree /, "");
    });

    const halfCreated = Effect.fnUntraced(function* (worktree: string) {
      const link = yield* Effect.orElseSucceed(fs.readFileString(path.join(worktree, ".git")), () => "");
      if (!link) return false;
      const gitDir = path.resolve(worktree, link.replace(/^gitdir:/, "").trim());
      return (yield* exists(path.join(gitDir, "locked"))) && !(yield* exists(path.join(gitDir, "index")));
    });
    const usable = Effect.fnUntraced(function* (worktree: string) {
      return (yield* exists(path.join(worktree, ".git"))) && !(yield* halfCreated(worktree));
    });

    const addWorktree = Effect.fnUntraced(function* (clone: string, target: string, request: DockWorktreeRequest) {
      const { baseBranch, featureBranch } = request;
      const add = (...args: string[]) => gitOnline(clone, "worktree", "add", ...args).pipe(
        Effect.catch((error) => Effect.flatMap(usable(target), (hookFailed) => hookFailed ? Effect.void : Effect.fail(error))),
      );
      yield* fetchBranch(clone, baseBranch).pipe(
        Effect.mapError((error) => failure(`Could not fetch ${baseBranch} of ${request.repository.fullName} on this device.\n${error.message}`)),
      );
      const chosen = yield* startingPoint(clone, request);
      const track = Effect.gen(function* () {
        if (!chosen.upstream || Option.isSome(yield* attempt(target, "rev-parse", "--verify", "--quiet", "@{upstream}"))) return;
        yield* attempt(target, "branch", `--set-upstream-to=${chosen.upstream}`);
      });
      if (Option.isNone(yield* attempt(clone, "rev-parse", "--verify", "--quiet", `refs/heads/${featureBranch}`))) {
        yield* add("--no-track", "-b", featureBranch, target, chosen.start);
        yield* track;
        return chosen.note;
      }
      const elsewhere = yield* checkedOutAt(clone, featureBranch);
      if (elsewhere && (yield* exists(elsewhere))) {
        return yield* failure(`The branch ${featureBranch} is already checked out in ${elsewhere} on this device. Switch that folder to another branch, then try again.`);
      }
      yield* add(...(elsewhere ? ["--force"] : []), target, featureBranch);
      if (chosen.upstream) yield* Effect.option(gitOnline(target, "merge", "--ff-only", chosen.start));
      yield* track;
      return undefined;
    });

    const createWorktree = Effect.fnUntraced(function* (target: string, request: DockWorktreeRequest, folders: readonly string[]) {
      yield* requireFreeSpace;
      const fullName = request.repository.fullName.toLowerCase();
      const clone = (yield* linkedClone(fullName, folders)) ?? (yield* inOrder(fullName, managedClone(request.repository)));
      return yield* inOrder(yield* fs.realPath(path.join(clone, ".git")), Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* attempt(clone, "worktree", "remove", "--force", "--force", target);
        yield* fs.remove(target, { recursive: true, force: true });
        return yield* addWorktree(clone, target, request).pipe(
          Effect.catchTag("CommandFailed", (error) => Effect.fail(failure(`Could not create the worktree on this device.\n${error.message}`))),
        );
      }));
    });

    const prepareWorktree = Effect.fn("Git.prepareWorktree")(function* (request: DockWorktreeRequest, folders: readonly string[]) {
      const target = toNative(request.path);
      const note = yield* inOrder(path.dirname(target), Effect.gen(function* () {
        if (!(yield* usable(target))) return yield* createWorktree(target, request, folders);
        const branch = yield* git(target, "branch", "--show-current");
        if (branch === request.featureBranch) return undefined;
        return yield* failure(`The worktree at ${request.path} is on ${branch || "no branch"}, not ${request.featureBranch}.`);
      }));
      const upstream = yield* attempt(target, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}");
      return {
        headSha: yield* git(target, "rev-parse", "HEAD"),
        ...(Option.isSome(upstream) && upstream.value ? { upstreamBranch: upstream.value } : {}),
        ...(note ? { note } : {}),
      };
    }, Effect.mapError(asFailure));

    const hasUnsavedWork = Effect.fnUntraced(function* ({ folder, linked }: { readonly folder: string; readonly linked: boolean }) {
      const changes = git(folder, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none");
      if (!(yield* halfCreated(folder)) && (yield* changes)) return true;
      const commits = linked ? ["HEAD"] : ["--exclude=refs/tags/*", "--all"];
      if ((yield* git(folder, "rev-list", "--count", ...commits, "--not", "--remotes")) !== "0") return true;
      if (!(yield* exists(path.join(folder, ".gitmodules")))) return false;
      const inSubmodules = yield* attempt(folder, "submodule", "foreach", "--quiet", "--recursive", "git rev-list --max-count=1 HEAD --not --remotes");
      return Option.exists(inSubmodules, (commit) => commit !== "");
    });

    const removeHome = Effect.fnUntraced(function* (home: string) {
      if (!(yield* exists(home))) return { removed: true };
      yield* processes.stop(home);
      const checkouts = (yield* Effect.forEach(yield* fs.readDirectory(home), Effect.fnUntraced(function* (name) {
        const folder = path.join(home, name);
        const entry = yield* Effect.option(fs.stat(path.join(folder, ".git")));
        return Option.isSome(entry) ? [{ folder, linked: entry.value.type !== "Directory" }] : [];
      }))).flat();
      if ((yield* Effect.filter(checkouts, hasUnsavedWork)).length > 0) return { removed: false };
      for (const { folder, linked } of checkouts) {
        if (!linked) continue;
        const clone = yield* fs.realPath(path.resolve(folder, yield* git(folder, "rev-parse", "--git-common-dir")));
        const branch = yield* git(folder, "branch", "--show-current");
        const force = (yield* halfCreated(folder)) ? ["--force", "--force"] : ["--force"];
        yield* inOrder(clone, Effect.gen(function* () {
          yield* git(clone, "worktree", "remove", ...force, folder);
          if (branch.startsWith(THREAD_BRANCH_PREFIX)) yield* attempt(clone, "branch", "-D", branch);
          const turns = yield* attempt(clone, "for-each-ref", "--format=%(refname)", `${turnSnapshotRefPrefix(path.basename(home))}/`);
          for (const ref of Option.getOrElse(turns, () => "").split(/\r?\n/).filter(Boolean)) yield* attempt(clone, "update-ref", "-d", ref);
        }));
      }
      yield* fs.remove(home, { recursive: true, force: true });
      return { removed: true };
    });

    const removeWorktree = Effect.fn("Git.removeWorktree")(function* (requested: string) {
      const home = toNative(requested);
      if (path.dirname(home) !== toNative(fromNative(paths.worktrees)) || !path.basename(home).replace(/^\.+$/, "")) {
        return yield* new DockFailure({ code: "not_a_worktree", message: `${requested} is not one of this dock's worktrees.` });
      }
      return yield* inOrder(home, removeHome(home));
    }, Effect.mapError(asFailure));

    return Git.of({ linkedRepositories, prepareWorktree, removeWorktree });
  }));
}
