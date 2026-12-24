import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

import { Effect, Schema } from "effect";

export interface LocalHost {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly bash: string;
  readonly env: Readonly<Record<string, string>>;
}

export class ShellMissing extends Schema.TaggedError<ShellMissing>()("ShellMissing", {
  platform: Schema.String,
}) {
  override get message() {
    return this.platform === "win32"
      ? "Autopr runs commands with Git Bash, which was not found. Install Git for Windows from https://git-scm.com/download/win and open Autopr again."
      : "Autopr runs commands with bash, which was not found on this computer.";
  }
}

const SHELL_ANSWERS_WITHIN_MS = 10_000;
const ENV_MARK = "__AUTOPR_ENV__";
const PRINT_ENVIRONMENT = `printf '${ENV_MARK}'; env -0 2>/dev/null || perl -e 'print "$_=$ENV{$_}\\0" for keys %ENV'`;
const OWN_NAMES = new Set(["_", "SHLVL", "PWD", "OLDPWD"]);

type Environment = Readonly<Record<string, string | undefined>>;
type Exists = (path: string) => boolean;

const defined = (env: Environment) =>
  Object.fromEntries(Object.entries(env).flatMap(([name, value]) => value === undefined ? [] : [[name, value]]));

const valueOf = (env: Environment, name: string) =>
  env[name] ?? Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];

function windowsBash(env: Environment, exists: Exists) {
  const beside = (valueOf(env, "Path") ?? "").split(";").filter(Boolean).flatMap((dir) =>
    exists(win32.join(dir, "git.exe")) ? [win32.join(dir, "..", "bin", "bash.exe"), win32.join(dir, "..", "..", "bin", "bash.exe")] : []);
  const roots = ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"].flatMap((name) => valueOf(env, name) ?? []);
  const local = valueOf(env, "LocalAppData");
  return [
    ...beside,
    ...roots.map((root) => win32.join(root, "Git", "bin", "bash.exe")),
    ...(local ? [win32.join(local, "Programs", "Git", "bin", "bash.exe")] : []),
  ].find(exists);
}

function unixBash(env: Environment, exists: Exists) {
  const dirs = [...(env.PATH ?? "").split(":"), "/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
  return dirs.filter((dir) => dir.startsWith("/")).map((dir) => posix.join(dir, "bash")).find(exists);
}

export function findBash(platform: NodeJS.Platform, env: Environment, exists: Exists = existsSync) {
  const chosen = env.AUTOPR_BASH;
  if (chosen && exists(chosen)) return chosen;
  return platform === "win32" ? windowsBash(env, exists) : unixBash(env, exists);
}

export function parseEnvironment(output: string): Record<string, string> {
  const start = output.indexOf(ENV_MARK);
  if (start < 0) return {};
  return Object.fromEntries(output.slice(start + ENV_MARK.length).split("\0").flatMap((entry) => {
    const at = entry.indexOf("=");
    const name = entry.slice(0, at);
    return at > 0 && !OWN_NAMES.has(name) && !name.startsWith("BASH_FUNC_") ? [[name, entry.slice(at + 1)]] : [];
  }));
}

const loginEnvironment = (shell: string, env: Record<string, string>) =>
  Effect.callback<Record<string, string>>((resume) => {
    const child = execFile(shell, ["-ilc", PRINT_ENVIRONMENT], {
      env,
      cwd: env.HOME,
      timeout: SHELL_ANSWERS_WITHIN_MS,
      killSignal: "SIGKILL",
      maxBuffer: 8 * 1_048_576,
    }, (_error, stdout) => resume(Effect.succeed(parseEnvironment(stdout))));
    child.stdin?.end();
    return Effect.sync(() => child.kill("SIGKILL"));
  });

export const findLocalHost = Effect.fn("findLocalHost")(function* () {
  const { platform } = process;
  const own = defined(process.env);
  const login = platform === "win32" ? {} : yield* loginEnvironment(own.SHELL || "/bin/sh", own);
  const env = { ...own, ...login };
  const bash = findBash(platform, env);
  if (!bash) return yield* new ShellMissing({ platform });
  return { platform, home: homedir(), bash, env } satisfies LocalHost;
});
