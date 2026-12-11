import { release } from "node:os";

import { Cause, Effect, FileSystem, Predicate } from "effect";
import { HttpClient, type HttpClientError } from "effect/http";

import { runCommand } from "./commands";
import { UserError } from "./errors";
import { freeBytes } from "./git";
import { DockPaths, WINDOWS } from "./paths";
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

const firstLine = (command: string, ...args: string[]) =>
  Effect.map(runCommand(command, args, { timeout: "15 seconds" }), (output) => output.split("\n")[0] ?? "");

export const supportedGit = (version: string) => {
  const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 31);
};

const unreachableReason = (error: Cause.TimeoutError | HttpClientError.HttpClientError) => {
  if (Cause.isTimeoutError(error)) return "it did not answer within 10 seconds";
  const { cause } = error.reason;
  const source = cause instanceof Error && cause.cause instanceof Error ? cause.cause : cause;
  const code = Predicate.hasProperty(source, "code") ? String(source.code) : "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "its name did not resolve";
  if (code === "ECONNREFUSED") return "the connection was refused";
  if (/CERT|TLS|SSL/.test(code)) return `its certificate was not accepted (${code})`;
  return code || "the network request failed";
};

const reachable = Effect.fnUntraced(function* (url: string) {
  const { host } = new URL(url);
  const response = yield* HttpClient.get(url).pipe(
    Effect.timeout("10 seconds"),
    Effect.mapError((error) => problem(`Could not reach ${host}: ${unreachableReason(error)}.`)),
  );
  return response.status < 500 ? host : yield* problem(`${host} answered with ${response.status}.`);
});

export const requireUser = Effect.suspend(() => process.getuid?.() === 0
  ? Effect.fail(problem("Run the dock as the user whose tools threads should use, not as root."))
  : Effect.void);

export const runDoctor = (site: Site, state: DockState) => Effect.all([
  check("Machine", Effect.as(requireUser, `${process.platform}/${process.arch} ${release()}`)),
  check("Disk", Effect.gen(function* () {
    const { root } = yield* DockPaths;
    yield* FileSystem.FileSystem.use((fs) => fs.makeDirectory(root, { recursive: true, mode: 0o700 }));
    const free = (yield* freeBytes(root)) / 1024 ** 3;
    return free >= 1 ? `${free.toFixed(0)} GB free` : yield* problem("Worktrees need 1 GB of free disk space.");
  })),
  check("Install", Effect.flatMap(verifyInstall(site), ({ checked, problems }) =>
    problems[0] ? Effect.fail(problem(problems[0])) : Effect.succeed(`${checked} files match`))),
  check("Pairing", state.pairing
    ? Effect.succeed(`${state.pairing.name}, ${state.pairing.accountLabel}`)
    : Effect.fail(problem("Not paired yet. Run \"autopr dock\" in a terminal."))),
  check("git", Effect.filterOrFail(firstLine("git", "--version"), supportedGit, (version) =>
    problem(`${version} is too old. Threads need Git 2.31 or newer.`))),
  check("gh", firstLine("gh", "--version").pipe(
    Effect.mapError(() => problem("Not installed. Threads can still work, but cannot use gh.")),
    Effect.tap(() => Effect.mapError(firstLine("gh", "auth", "status"), () => problem("Not signed in. Run \"gh auth login\"."))),
  ), "warning"),
  ...(WINDOWS ? [check("Git Bash", findBash)] : []),
  check("Autopr", Effect.map(
    Effect.all([reachable(site.origin), reachable(`${site.convexUrl}/version`)], { concurrency: "unbounded" }),
    (hosts) => hosts.join(" and "),
  )),
], { concurrency: "unbounded" });
