import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { fakeSession } from "../test/sandboxes";
import { githubCredentialHelper, installGithubCredentials, removeGithubCredentials } from "./github-credentials";
import { SANDBOX_HOME } from "./repo-path";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function localMachine() {
  const home = mkdtempSync(join(tmpdir(), "autopr-github-home-"));
  homes.push(home);
  const local = (text: string) => text.replaceAll(SANDBOX_HOME, home);
  const bin = join(home, "bin");
  mkdirSync(bin);
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const at = (path: string) => join(home, path);
  const helper = at(".autopr/github/git-credential");
  const calls: { command: string; stdin?: string }[] = [];
  const session = fakeSession({
    run: async (command: string, options?: { stdin?: string }) => {
      calls.push({ command, stdin: options?.stdin });
      const result = spawnSync("sh", ["-c", `umask 022\n${local(command)}`], { encoding: "utf8", env, input: options?.stdin ?? "" });
      if (existsSync(helper)) writeFileSync(helper, local(readFileSync(helper, "utf8")));
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr, timedOut: false };
    },
  } as never, { workDir: SANDBOX_HOME });
  const onSignIn = (intercept: (run: typeof session.sdk.run, ...args: Parameters<typeof session.sdk.run>) => unknown) => {
    const run = session.sdk.run.bind(session.sdk);
    session.sdk.run = ((...args: Parameters<typeof run>) => args[1]?.stdin === undefined ? run(...args) : intercept(run, ...args)) as typeof run;
  };
  const stub = (name: string, script: string) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\nPATH=\${PATH#*:}\nexec ${name} "$@"\n`, { mode: 0o755 });
  const mode = (path: string) => (statSync(at(path)).mode & 0o777).toString(8);
  const staged = () => existsSync(at(".autopr/github")) ? readdirSync(at(".autopr/github")).filter((name) => name.startsWith(".staged-")) : [];
  const password = (url: string) => {
    const result = spawnSync("git", ["credential", "fill"], { encoding: "utf8", env, input: `url=${url}\n\n` });
    return result.status === 0 ? /^password=(.*)$/m.exec(result.stdout)?.[1] : undefined;
  };
  const git = (...args: string[]) => spawnSync("git", args, { encoding: "utf8", env }).stdout.trim();
  const helpers = () => spawnSync("git", ["config", "--global", "--get-all", "credential.https://github.com.helper"], { encoding: "utf8", env }).stdout;
  return { home, at, session, calls, onSignIn, stub, mode, staged, password, git, helpers };
}

const credentials = { token: "ghu_turn_token", username: "ada", name: "Ada Lovelace", email: "ada@example.com" };

describe("sandbox GitHub sign-in", () => {
  it("lets git and gh use the turn's token for github.com only, as the user", async () => {
    const machine = localMachine();
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", credentials));

    expect(machine.password("https://github.com/acme/widget.git")).toBe("ghu_turn_token");
    expect(machine.password("https://evil.example/acme/widget.git")).toBeUndefined();
    expect(machine.git("config", "--global", "user.name")).toBe("Ada Lovelace");
    expect(machine.git("config", "--global", "user.email")).toBe("ada@example.com");
    expect(readFileSync(join(machine.home, ".config/gh/hosts.yml"), "utf8")).toContain('oauth_token: "ghu_turn_token"');
  });

  it("signs in with one command that carries the token on standard input only", async () => {
    const machine = localMachine();
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", credentials));
    expect(machine.calls).toHaveLength(1);
    const [{ command, stdin }] = machine.calls as [{ command: string; stdin: string }];
    expect(Buffer.from(stdin.split("\n")[0] ?? "", "base64").toString()).toBe(credentials.token);
    expect(command).not.toContain(credentials.token);
    expect(command).not.toContain(Buffer.from(credentials.token).toString("base64"));
  });

  it("keeps the files private from the moment they are written", async () => {
    const machine = localMachine();
    machine.stub("chmod", 'for file in "$@"; do if [ -e "$file" ]; then stat -c %a "$file" "${file%/*}"/input* >> "$HOME/written"; fi; done');
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", credentials));
    expect(new Set(readFileSync(machine.at("written"), "utf8").trim().split("\n"))).toEqual(new Set(["600"]));
  });

  it("gives the files and directories their modes without changing those of the user's Git config", async () => {
    const machine = localMachine();
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", credentials));
    expect([".autopr/github/token", ".config/gh/hosts.yml", ".autopr/github/git-credential"].map(machine.mode)).toEqual(["600", "600", "700"]);
    expect([".autopr/github", ".autopr/github/holders", ".config/gh"].map(machine.mode)).toEqual(["700", "700", "700"]);
    expect([".autopr", ".config", ".gitconfig"].map(machine.mode)).toEqual(["755", "755", "644"]);
    expect(machine.staged()).toEqual([]);
  });

  it("delivers every value byte for byte", async () => {
    const machine = localMachine();
    const odd = "'q' \"d\" $HOME $(id) `id` %s %% \\n \\ é 日本 🦉\nnext\n";
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", { token: `t${odd}`, username: `u${odd}`, name: `n${odd}`, email: `e${odd}` }));
    expect(readFileSync(machine.at(".autopr/github/token"), "utf8")).toBe(`t${odd}`);
    const hosts = readFileSync(machine.at(".config/gh/hosts.yml"), "utf8");
    expect(hosts).toContain(`    oauth_token: ${JSON.stringify(`t${odd}`)}\n    user: ${JSON.stringify(`u${odd}`)}\n`);
    expect(readFileSync(machine.at(".autopr/github/git-credential"), "utf8"))
      .toBe(githubCredentialHelper(`u${odd}`).replaceAll(SANDBOX_HOME, machine.home));
    const config = (key: string) => spawnSync("git", ["config", "--file", machine.at(".gitconfig"), "--null", "--get", key], { encoding: "utf8" }).stdout;
    expect(config("user.name")).toBe(`n${odd}\0`);
    expect(config("user.email")).toBe(`e${odd}\0`);
  });

  it.each([
    ["nothing", () => 0],
    ["part of the token", () => 5],
    ["only the token", (stdin: string) => stdin.indexOf("\n") + 1],
    ["all but the last byte", (stdin: string) => stdin.length - 1],
  ])("installs nothing when %s arrives, and keeps the login that was there", async (_, length) => {
    const machine = localMachine();
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", credentials));
    machine.onSignIn((run, command, options) => run(command, { ...options, stdin: options?.stdin?.slice(0, length(options.stdin)) }));
    const failure = await Effect.runPromise(Effect.flip(installGithubCredentials(machine.session, "run-1", { ...credentials, token: "ghu_next" })));
    expect(failure.message).toBe("Could not sign the sandbox in to GitHub.");
    expect(machine.password("https://github.com/acme/widget.git")).toBe("ghu_turn_token");
    expect(readFileSync(machine.at(".config/gh/hosts.yml"), "utf8")).toContain('oauth_token: "ghu_turn_token"');
    expect(machine.staged()).toEqual([]);
  });

  it("cleans up after a failure midway, and signing out still restores the user's own login", async () => {
    const machine = localMachine();
    mkdirSync(machine.at(".config/gh"), { recursive: true });
    writeFileSync(machine.at(".config/gh/hosts.yml"), "github.com:\n    oauth_token: mine\n");
    machine.stub("mv", 'case "$*" in *.staged-*hosts.yml*) exit 1 ;; esac');
    const failure = await Effect.runPromise(Effect.flip(installGithubCredentials(machine.session, "run-1", credentials)));
    expect(failure.message).toBe("Could not sign the sandbox in to GitHub.");
    expect(machine.staged()).toEqual([]);

    await Effect.runPromise(removeGithubCredentials(machine.session, "run-1"));
    expect(readFileSync(machine.at(".config/gh/hosts.yml"), "utf8")).toBe("github.com:\n    oauth_token: mine\n");
    expect(existsSync(machine.at(".autopr/github"))).toBe(false);
  });

  it("removes what was staged when the connection drops while the script runs", async () => {
    const machine = localMachine();
    let left: string[] = [];
    machine.onSignIn(async (run, command, options) => {
      await run(command.slice(0, command.indexOf("chmod 600")), options);
      left = machine.staged();
      throw new Error("connection lost");
    });
    const failure = await Effect.runPromise(Effect.flip(installGithubCredentials(machine.session, "run-1", credentials)));
    expect(failure.message).toBe("connection lost");
    expect(left).toHaveLength(1);
    expect(machine.staged()).toEqual([]);
    expect(existsSync(machine.at(".autopr/github/token"))).toBe(false);
  });

  it("swaps in a rotated token for a running turn and removes every trace when the turn ends", async () => {
    const machine = localMachine();
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", { ...credentials, token: "ghu_old" }));
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", credentials));
    expect(machine.password("https://github.com/acme/widget.git")).toBe("ghu_turn_token");
    expect(machine.helpers()).toBe(`\n${join(machine.home, ".autopr/github/git-credential")}\n`);

    await Effect.runPromise(removeGithubCredentials(machine.session, "run-1"));
    expect(machine.password("https://github.com/acme/widget.git")).toBeUndefined();
    expect(machine.helpers()).toBe("");
    expect(existsSync(join(machine.home, ".autopr/github"))).toBe(false);
    expect(existsSync(join(machine.home, ".config/gh/hosts.yml"))).toBe(false);
  });

  it("keeps the login while a side thread's run on the same machine still holds it", async () => {
    const machine = localMachine();
    await Effect.runPromise(installGithubCredentials(machine.session, "parent-run", credentials));
    await Effect.runPromise(installGithubCredentials(machine.session, "side-run", credentials));

    await Effect.runPromise(removeGithubCredentials(machine.session, "parent-run"));
    expect(machine.password("https://github.com/acme/widget.git")).toBe("ghu_turn_token");

    await Effect.runPromise(removeGithubCredentials(machine.session, "side-run"));
    expect(machine.password("https://github.com/acme/widget.git")).toBeUndefined();
  });

  it("makes gh use the turn's login over an existing one, and restores the existing one afterwards", async () => {
    const machine = localMachine();
    mkdirSync(join(machine.home, ".config/gh"), { recursive: true });
    writeFileSync(join(machine.home, ".config/gh/hosts.yml"), "github.com:\n    oauth_token: mine\n");
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", credentials));
    expect(readFileSync(join(machine.home, ".config/gh/hosts.yml"), "utf8")).toContain('oauth_token: "ghu_turn_token"');
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", credentials));

    await Effect.runPromise(removeGithubCredentials(machine.session, "run-1"));
    expect(readFileSync(join(machine.home, ".config/gh/hosts.yml"), "utf8")).toBe("github.com:\n    oauth_token: mine\n");
  });

  it("restores the machine's own GitHub credential helper afterwards, and leaves it alone when nothing was installed", async () => {
    const machine = localMachine();
    const own = "!f() { echo username=me; echo password=machine-own; }; f";
    spawnSync("git", ["config", "--global", "--add", "credential.https://github.com.helper", own], { env: { PATH: process.env.PATH, HOME: machine.home } });

    await Effect.runPromise(removeGithubCredentials(machine.session, "never-signed-in"));
    expect(machine.password("https://github.com/acme/widget.git")).toBe("machine-own");

    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", credentials));
    await Effect.runPromise(installGithubCredentials(machine.session, "run-1", credentials));
    expect(machine.password("https://github.com/acme/widget.git")).toBe("ghu_turn_token");

    await Effect.runPromise(removeGithubCredentials(machine.session, "run-1"));
    expect(machine.helpers()).toBe(`${own}\n`);
    expect(machine.password("https://github.com/acme/widget.git")).toBe("machine-own");
  });

  it("keeps a new turn's login when the previous turn releases the machine while it signs in", async () => {
    const machine = localMachine();
    await Effect.runPromise(installGithubCredentials(machine.session, "old-run", credentials));
    let releasedMidway = false;
    machine.onSignIn(async (run, ...args) => {
      releasedMidway = true;
      await Effect.runPromise(removeGithubCredentials(machine.session, "old-run"));
      return run(...args);
    });

    await Effect.runPromise(installGithubCredentials(machine.session, "new-run", credentials));
    expect(releasedMidway).toBe(true);
    expect(machine.password("https://github.com/acme/widget.git")).toBe("ghu_turn_token");
  });
});
