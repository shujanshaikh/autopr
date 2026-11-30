import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { fakeSession } from "../test/sandboxes";
import { installGithubCredentials, removeGithubCredentials } from "./github-credentials";
import { SANDBOX_HOME } from "./repo-path";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function localMachine() {
  const home = mkdtempSync(join(tmpdir(), "autopr-github-home-"));
  homes.push(home);
  const local = (text: string) => text.replaceAll(SANDBOX_HOME, home);
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const session = fakeSession({
    run: async (command: string) => {
      const result = spawnSync("sh", ["-c", local(command)], { encoding: "utf8", env });
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr, timedOut: false };
    },
    files: {
      write: async (files: Record<string, string>, options?: { mode?: number }) => {
        for (const [path, contents] of Object.entries(files)) {
          mkdirSync(dirname(local(path)), { recursive: true });
          writeFileSync(local(path), local(contents));
          if (options?.mode !== undefined) chmodSync(local(path), options.mode);
        }
      },
    },
  } as never, { workDir: SANDBOX_HOME });
  const password = (url: string) => {
    const result = spawnSync("git", ["credential", "fill"], { encoding: "utf8", env, input: `url=${url}\n\n` });
    return result.status === 0 ? /^password=(.*)$/m.exec(result.stdout)?.[1] : undefined;
  };
  const git = (...args: string[]) => spawnSync("git", args, { encoding: "utf8", env }).stdout.trim();
  const helpers = () => spawnSync("git", ["config", "--global", "--get-all", "credential.https://github.com.helper"], { encoding: "utf8", env }).stdout;
  return { home, session, password, git, helpers };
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
    expect(spawnSync("stat", ["-c", "%a", join(machine.home, ".autopr/github/token")], { encoding: "utf8" }).stdout.trim()).toBe("600");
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
    const write = machine.session.sdk.files.write.bind(machine.session.sdk.files);
    let releasedMidway = false;
    machine.session.sdk.files.write = (async (...args: Parameters<typeof write>) => {
      if (!releasedMidway) {
        releasedMidway = true;
        await Effect.runPromise(removeGithubCredentials(machine.session, "old-run"));
      }
      return write(...args);
    }) as typeof write;

    await Effect.runPromise(installGithubCredentials(machine.session, "new-run", credentials));
    expect(releasedMidway).toBe(true);
    expect(machine.password("https://github.com/acme/widget.git")).toBe("ghu_turn_token");
  });
});
