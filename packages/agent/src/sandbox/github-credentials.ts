import { Effect } from "effect";

import { SandboxError, SandboxProviderFailure } from "./errors";
import { runSandboxCommand } from "./execute";
import type { SandboxSession } from "./handle";
import { SANDBOX_HOME } from "./repo-path";
import { shellQuote } from "./shell";

const GITHUB_DIR = `${SANDBOX_HOME}/.autopr/github`;
const TOKEN_FILE = `${GITHUB_DIR}/token`;
const HELPER_FILE = `${GITHUB_DIR}/git-credential`;
const HOLDERS_DIR = `${GITHUB_DIR}/holders`;
const LOCK_FILE = `${SANDBOX_HOME}/.autopr/github.lock`;
const GH_DIR = `${SANDBOX_HOME}/.config/gh`;
const GH_HOSTS_FILE = `${GH_DIR}/hosts.yml`;
const GH_BACKUP_FILE = `${GH_DIR}/hosts.yml.autopr-backup`;
const GH_MARKER = "# autopr-turn-login";
const HELPER_KEY = "credential.https://github.com.helper";
const HELPER_BACKUP_FILE = `${SANDBOX_HOME}/.autopr/github-helpers.backup`;
const STALE_HOLDER_MINUTES = 8 * 60;

export interface SandboxGithubCredentials {
  readonly token: string;
  readonly username: string;
  readonly name: string;
  readonly email: string;
}

export function githubCredentialHelper(username: string) {
  return [
    "#!/bin/sh",
    '[ "$1" = get ] || exit 0',
    `token=$(cat ${shellQuote(TOKEN_FILE)} 2>/dev/null) || exit 0`,
    '[ -n "$token" ] || exit 0',
    `printf 'username=%s\\npassword=%s\\n' ${shellQuote(username)} "$token"`,
    "",
  ].join("\n");
}

const ghHosts = (credentials: SandboxGithubCredentials) => [
  GH_MARKER,
  "github.com:",
  `    oauth_token: ${JSON.stringify(credentials.token)}`,
  `    user: ${JSON.stringify(credentials.username)}`,
  "    git_protocol: https",
  "",
].join("\n");

const holderFile = (holder: string) => `${HOLDERS_DIR}/${holder.replace(/[^A-Za-z0-9_-]/g, "_")}`;
const locked = (script: string[]) => [
  `mkdir -p ${shellQuote(`${SANDBOX_HOME}/.autopr`)}`,
  `exec 8>${shellQuote(LOCK_FILE)}`,
  "flock 8",
  ...script,
].join("\n");
const ours = `head -n 1 ${shellQuote(GH_HOSTS_FILE)} 2>/dev/null | grep -qx ${shellQuote(GH_MARKER)}`;
const helperInstalled = `git config --global --get-all ${shellQuote(HELPER_KEY)} 2>/dev/null | grep -qxF ${shellQuote(HELPER_FILE)}`;
const restoreHelpers = [
  `if ${helperInstalled}; then`,
  `  git config --global --unset-all ${shellQuote(HELPER_KEY)} 2>/dev/null || true`,
  `  if [ -f ${shellQuote(HELPER_BACKUP_FILE)} ]; then while IFS= read -r helper; do git config --global --add ${shellQuote(HELPER_KEY)} "$helper"; done < ${shellQuote(HELPER_BACKUP_FILE)}; fi`,
  "fi",
  `rm -f ${shellQuote(HELPER_BACKUP_FILE)}`,
].join("\n");

export const removeGithubCredentialsScript = (holder: string) => locked([
  `rm -f ${shellQuote(holderFile(holder))}`,
  `find ${shellQuote(HOLDERS_DIR)} -type f -mmin +${STALE_HOLDER_MINUTES} -delete 2>/dev/null`,
  `if [ -n "$(ls -A ${shellQuote(HOLDERS_DIR)} 2>/dev/null)" ]; then exit 0; fi`,
  restoreHelpers,
  `if ${ours}; then rm -f ${shellQuote(GH_HOSTS_FILE)}; fi`,
  `if [ -e ${shellQuote(GH_BACKUP_FILE)} ] && [ ! -e ${shellQuote(GH_HOSTS_FILE)} ]; then mv -f ${shellQuote(GH_BACKUP_FILE)} ${shellQuote(GH_HOSTS_FILE)}; fi`,
  `rm -rf ${shellQuote(GITHUB_DIR)}`,
]);

const base64Lines = (contents: string[]) => contents.map((content) => `${Buffer.from(content).toString("base64")}\n`).join("");

const failed = (session: SandboxSession, message: string) =>
  new SandboxError({ sandboxId: session.sandbox.id, reason: new SandboxProviderFailure({ message }) });

export const installGithubCredentials = Effect.fnUntraced(function* (
  session: SandboxSession,
  holder: string,
  credentials: SandboxGithubCredentials,
) {
  const staged = `${GITHUB_DIR}/.staged-${crypto.randomUUID()}`;
  const run = (script: string, stdin?: string) => runSandboxCommand(session, script, { cwd: SANDBOX_HOME, stdin });
  const input = base64Lines([credentials.token, ghHosts(credentials), githubCredentialHelper(credentials.username)]);
  const configured = yield* run(locked([
    "set -e",
    `mkdir -p -m 700 ${shellQuote(GITHUB_DIR)} ${shellQuote(HOLDERS_DIR)} ${shellQuote(staged)} ${shellQuote(GH_DIR)}`,
    `touch ${shellQuote(holderFile(holder))}`,
    "(",
    "  umask 077",
    `  cat > ${shellQuote(`${staged}/input`)}`,
    `  [ "$(wc -c < ${shellQuote(`${staged}/input`)})" -eq ${input.length} ]`,
    `  split -l 1 -a 1 ${shellQuote(`${staged}/input`)} ${shellQuote(`${staged}/input-`)}`,
    `  base64 -d ${shellQuote(`${staged}/input-a`)} > ${shellQuote(`${staged}/token`)}`,
    `  base64 -d ${shellQuote(`${staged}/input-b`)} > ${shellQuote(`${staged}/hosts.yml`)}`,
    `  base64 -d ${shellQuote(`${staged}/input-c`)} > ${shellQuote(`${staged}/git-credential`)}`,
    ")",
    `chmod 600 ${shellQuote(`${staged}/token`)} ${shellQuote(`${staged}/hosts.yml`)}`,
    `chmod 700 ${shellQuote(`${staged}/git-credential`)}`,
    `mv -f ${shellQuote(`${staged}/token`)} ${shellQuote(TOKEN_FILE)}`,
    `mv -f ${shellQuote(`${staged}/git-credential`)} ${shellQuote(HELPER_FILE)}`,
    `if [ -e ${shellQuote(GH_HOSTS_FILE)} ] && ! ${ours} && [ ! -e ${shellQuote(GH_BACKUP_FILE)} ]; then mv -f ${shellQuote(GH_HOSTS_FILE)} ${shellQuote(GH_BACKUP_FILE)}; fi`,
    `mv -f ${shellQuote(`${staged}/hosts.yml`)} ${shellQuote(GH_HOSTS_FILE)}`,
    `rm -rf ${shellQuote(staged)}`,
    `if ! ${helperInstalled} && [ ! -e ${shellQuote(HELPER_BACKUP_FILE)} ]; then git config --global --get-all ${shellQuote(HELPER_KEY)} > ${shellQuote(HELPER_BACKUP_FILE)} 2>/dev/null || true; fi`,
    `git config --global --unset-all ${shellQuote(HELPER_KEY)} 2>/dev/null || true`,
    `git config --global --add ${shellQuote(HELPER_KEY)} ''`,
    `git config --global --add ${shellQuote(HELPER_KEY)} ${shellQuote(HELPER_FILE)}`,
    `git config --global user.name ${shellQuote(credentials.name)}`,
    `git config --global user.email ${shellQuote(credentials.email)}`,
  ]), input).pipe(Effect.onError(() => run(`rm -rf ${shellQuote(staged)}`).pipe(Effect.ignore)));
  if (configured.exitCode !== 0) {
    yield* run(`rm -rf ${shellQuote(staged)}`).pipe(Effect.ignore);
    return yield* failed(session, "Could not sign the sandbox in to GitHub.");
  }
});

export const removeGithubCredentials = Effect.fnUntraced(function* (session: SandboxSession, holder: string) {
  const removed = yield* runSandboxCommand(session, removeGithubCredentialsScript(holder), { cwd: SANDBOX_HOME });
  if (removed.exitCode !== 0) return yield* failed(session, "Could not remove the sandbox's GitHub credentials.");
});
