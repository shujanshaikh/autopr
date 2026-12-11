import { Cause, Effect, FileSystem, Predicate } from "effect";
import { HttpClient, type HttpClientError, Url } from "effect/http";

import { Commands } from "./commands";
import { UserError } from "./errors";
import { Host } from "./host";
import { DockPaths } from "./paths";
import { findBash } from "./processes";
import type { Site } from "./site";
import type { DockState } from "./state";
import { verifyInstall } from "./verify";

export interface Check {
  readonly name: string;
  readonly status: "ok" | "warning" | "failed";
  readonly detail: string;
}

const problem = (message: string) => new UserError({ message });

const check = <E extends { readonly message: string }, R>(name: string, work: Effect.Effect<string, E, R>, failed: Check["status"] = "failed") =>
  Effect.match(work, {
    onSuccess: (detail): Check => ({ name, status: "ok", detail }),
    onFailure: (error): Check => ({ name, status: failed, detail: error.message.trim().split("\n")[0] ?? "" }),
  });

const firstLine = Effect.fnUntraced(function* (command: string, ...args: string[]) {
  const commands = yield* Commands;
  const output = yield* commands.run(command, args, { timeout: "15 seconds" });
  return output.split("\n")[0] ?? "";
});

export const supportedGit = (version: string) => {
  const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 31);
};

const unreachableReason = (error: Cause.TimeoutError | HttpClientError.HttpClientError) => {
  if (Cause.isTimeoutError(error)) return "it did not answer within 10 seconds";
  const { cause } = error.reason;
  const source = Predicate.isError(cause) && Predicate.isError(cause.cause) ? cause.cause : cause;
  const code = Predicate.hasProperty(source, "code") ? String(source.code) : "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "its name did not resolve";
  if (code === "ECONNREFUSED") return "the connection was refused";
  if (/CERT|TLS|SSL/.test(code)) return `its certificate was not accepted (${code})`;
  return code || "the network request failed";
};

const reachable = Effect.fnUntraced(function* (url: string) {
  const { host } = yield* Effect.mapError(Effect.fromResult(Url.fromString(url)), ({ message }) => problem(message));
  const response = yield* HttpClient.get(url).pipe(
    Effect.timeout("10 seconds"),
    Effect.mapError((error) => problem(`Could not reach ${host}: ${unreachableReason(error)}.`)),
  );
  return response.status < 500 ? host : yield* problem(`${host} answered with ${response.status}.`);
});

export const requireUser = Effect.gen(function* () {
  const { isRoot } = yield* Host;
  if (isRoot) return yield* problem("Run the dock as the user whose tools threads should use, not as root.");
});

const diskSpace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  const { root } = yield* DockPaths;
  yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
  const free = (yield* host.freeBytes(root)) / 1024 ** 3;
  return free >= 1 ? `${free.toFixed(0)} GB free` : yield* problem("Worktrees need 1 GB of free disk space.");
});

const installedFiles = Effect.fnUntraced(function* (site: Site) {
  const { checked, problems } = yield* verifyInstall(site);
  return problems[0] ? yield* problem(problems[0]) : `${checked} files match`;
});

const githubCli = Effect.gen(function* () {
  const version = yield* Effect.mapError(firstLine("gh", "--version"), () => problem("Not installed. Threads can still work, but cannot use gh."));
  yield* Effect.mapError(firstLine("gh", "auth", "status"), () => problem("Not signed in. Run \"gh auth login\"."));
  return version;
});

export const runDoctor = Effect.fn("runDoctor")(function* (site: Site, state: DockState) {
  const { arch, isWindows, platform, release } = yield* Host;
  return yield* Effect.all([
    check("Machine", Effect.as(requireUser, `${platform}/${arch} ${release}`)),
    check("Disk", diskSpace),
    check("Install", installedFiles(site)),
    check("Pairing", state.pairing
      ? Effect.succeed(`${state.pairing.name}, ${state.pairing.accountLabel}`)
      : Effect.fail(problem("Not paired yet. Run \"autopr dock\" in a terminal."))),
    check("git", Effect.filterOrFail(firstLine("git", "--version"), supportedGit, (version) =>
      problem(`${version} is too old. Threads need Git 2.31 or newer.`))),
    check("gh", githubCli, "warning"),
    ...(isWindows ? [check("Git Bash", findBash)] : []),
    check("Autopr", Effect.map(
      Effect.all([reachable(site.origin), reachable(`${site.convexUrl}/version`)], { concurrency: "unbounded" }),
      (hosts) => hosts.join(" and "),
    )),
  ], { concurrency: "unbounded" });
});
