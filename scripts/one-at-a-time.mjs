import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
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

const cachedLocally = () => {
  if (process.env.TURBO_FORCE || !["turbo run test", "turbo run //#check:repo"].includes(command.join(" "))) return false;
  const plan = spawnSync("turbo", [...command.slice(1), "--dry=json"], { encoding: "utf8" });
  if (plan.status !== 0) return false;
  try {
    const tasks = JSON.parse(plan.stdout).tasks.filter((task) => task.command !== "<NONEXISTENT>");
    return tasks.length > 0 && tasks.every((task) => task.cache.status === "HIT" && task.cache.local);
  } catch {
    return false;
  }
};

if (cachedLocally()) finish(run(command[0], command.slice(1)));

console.error(`Waiting up to ${MAX_WAIT_SECONDS}s for another autopr check, test or build on this machine to finish.`);
const second = locked("--wait", MAX_WAIT_SECONDS);
if (second.status !== LOCK_BUSY) finish(second);

console.error("Still busy; running anyway.");
finish(run(command[0], command.slice(1)));
