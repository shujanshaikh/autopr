import { spawnSync } from "node:child_process";
import { mkdirSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const command = process.argv.slice(2);
const run = (file, args) => spawnSync(file, args, { stdio: "inherit" });
const finish = ({ status, error }) => {
  if (error) throw error;
  process.exit(status ?? 1);
};

const hasFlock = !process.env.CI && spawnSync("flock", ["--version"], { stdio: "ignore" }).status === 0;
if (!hasFlock) finish(run(command[0], command.slice(1)));

const MAX_WAIT_SECONDS = "600";
const LOCK_BUSY = 75;
const cacheDir = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "autopr");
const lock = join(cacheDir, "heavy-command.lock");
mkdirSync(cacheDir, { recursive: true });

const locked = (...wait) => run("flock", [...wait, "--conflict-exit-code", String(LOCK_BUSY), "--close", lock, ...command]);

const first = locked("--nonblock");
if (first.status !== LOCK_BUSY) finish(first);

const plainRun = ["turbo run test", "turbo run //#check:repo"].includes(command.join(" "));
const cacheOverride = process.env.TURBO_FORCE || process.env.TURBO_CACHE || process.env.TURBO_REMOTE_ONLY;
if (plainRun && !cacheOverride) {
  const cached = spawnSync("turbo", [...command.slice(1), "--cache=local:r"], {
    env: { ...process.env, AUTOPR_CACHE_ONLY: "1" },
  });
  if (cached.status === 0) {
    writeSync(1, cached.stdout);
    writeSync(2, cached.stderr);
    process.exit(0);
  }
}

console.error(`Waiting up to ${MAX_WAIT_SECONDS}s for another autopr check, test or build on this machine to finish.`);
const second = locked("--wait", MAX_WAIT_SECONDS);
if (second.status !== LOCK_BUSY) finish(second);

console.error("Still busy; running anyway.");
finish(run(command[0], command.slice(1)));
