import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { connect, folder, forget, gitIn, repository } from "./test/client";
import { fakeAnthropic, type Step } from "./test/fake-anthropic";

interface ThreadView {
  readonly activity: string;
  readonly title: string;
  readonly run?: { readonly runId: string };
  readonly lastRun?: { readonly outcome: string; readonly issue?: { readonly message: string } };
  readonly featureBranch?: string;
  readonly workDir: string;
  readonly approvals: readonly { readonly id: string; readonly title: string; readonly detail: string; readonly remember?: string }[];
}

interface StoredMessage {
  readonly messageId: string;
  readonly role: string;
  readonly parts: readonly { readonly type: string; readonly text?: string; readonly state?: string; readonly output?: unknown }[];
  readonly metadata?: { readonly run?: { readonly completedAt?: number } };
}

type Client = Awaited<ReturnType<typeof connect>>;

const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9/v1");
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.startsWith("http://127.0.0.1") ? real(input, init) : Promise.reject(new Error("The tests stay offline."));
  });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function model(...steps: Step[]) {
  const provider = await fakeAnthropic(...steps);
  vi.stubEnv("ANTHROPIC_BASE_URL", provider.url);
  cleanups.push(provider.close);
  return provider;
}

async function open(dataDir?: string) {
  const client = await connect(dataDir);
  cleanups.push(() => forget(client.dataDir, client.worktreesDir));
  cleanups.push(client.close);
  await client.call("keys:set", { anthropic: "sk-test-key" });
  return client;
}

function place(path: string) {
  cleanups.push(() => forget(path));
  return path;
}

async function thread(client: Client, path: string, options: object = {}) {
  const { projectId } = await client.call<{ projectId: string }>("projects:add", { path });
  const threadId = await client.call<string>("threads:create", { projectId, ...options });
  return { projectId, threadId, path: `/api/project/${projectId}/thread/${threadId}` };
}

const say = (client: Client, path: string, text: string) =>
  client.http<{ runId: string }>("POST", `${path}/agent`, { message: { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] } });

const idle = (client: Client, threadId: string) => client.wait<ThreadView>("threads:get", { threadId }, (view) => !view.run);
const asking = (client: Client, threadId: string) => client.wait<ThreadView>("threads:get", { threadId }, (view) => view.approvals.length > 0);

describe("a thread on this computer", () => {
  it("edits the folder after the user allows it, and streams the reply", async () => {
    await model({ tool: "write", input: { path: "hello.txt", content: "Hi\n" } }, { text: "Done." });
    const client = await open();
    const repo = place(repository());
    const made = await thread(client, repo);
    const { runId } = await say(client, made.path, "Add a greeting");
    const chunks = client.chunks(made.threadId, runId);

    const waiting = await asking(client, made.threadId);
    expect(waiting.activity).toBe("needs_you");
    expect(waiting.approvals[0]).toMatchObject({ title: "Change a file", detail: "hello.txt" });
    expect(existsSync(join(repo, "hello.txt"))).toBe(false);

    await client.call("approvals:answer", { threadId: made.threadId, id: waiting.approvals[0]?.id, answer: "once" });
    expect((await idle(client, made.threadId)).lastRun).toEqual({ outcome: "succeeded" });
    expect(readFileSync(join(repo, "hello.txt"), "utf8")).toBe("Hi\n");

    const types = (await chunks).map(({ type }) => type);
    expect(types[0]).toBe("start");
    expect(types.at(-1)).toBe("finish");
    const messages = await client.wait<StoredMessage[]>("messages:listLatestTurn", { threadId: made.threadId }, () => true);
    expect(messages.map(({ role }) => role)).toEqual(["user", "assistant"]);
    expect(messages[1]?.parts.at(-1)?.text).toBe("Done.");
    expect(messages[1]?.metadata?.run?.completedAt).toBeGreaterThan(0);
  });

  it("keeps its own copy of an attached picture and shows it to the model", async () => {
    const provider = await model({ text: "A dot." });
    const client = await open();
    const made = await thread(client, place(repository()));
    const picture = join(place(folder()), "a dot.png");
    writeFileSync(picture, "png");
    const file = { type: "file", filename: "a dot.png", mediaType: "image/png", url: pathToFileURL(picture).href };
    await client.http("POST", `${made.path}/agent`, { message: { id: "m1", role: "user", parts: [file, { type: "text", text: "What is this?" }] } });
    await idle(client, made.threadId);
    forget(picture);
    const [message] = await client.wait<(StoredMessage & { readonly parts: readonly { readonly url?: string }[] })[]>("messages:listLatestTurn", { threadId: made.threadId }, () => true);
    const url = message?.parts[0]?.url ?? "";
    expect(url).not.toBe(file.url);
    expect(readFileSync(fileURLToPath(url), "utf8")).toBe("png");
    expect(JSON.stringify(provider.requests)).toContain(Buffer.from("png").toString("base64"));
  });

  it("tells the model when the user says no", async () => {
    const provider = await model({ tool: "bash", input: { command: "touch made-it" } }, { text: "Understood." });
    const client = await open();
    const repo = place(repository());
    const made = await thread(client, repo);
    await say(client, made.path, "Try something");
    const [approval] = (await asking(client, made.threadId)).approvals;
    await client.call("approvals:answer", { threadId: made.threadId, id: approval?.id, answer: "deny" });
    await idle(client, made.threadId);
    expect(existsSync(join(repo, "made-it"))).toBe(false);
    expect(provider.requests.at(-1)).toContain("The user did not allow this call.");
  });

  it("stops asking once the user allows everything", async () => {
    await model({ tool: "bash", input: { command: "touch one" } }, { tool: "bash", input: { command: "touch two" } }, { text: "Both made." });
    const client = await open();
    const repo = place(repository());
    const made = await thread(client, repo);
    await say(client, made.path, "Make files");
    await asking(client, made.threadId);
    await client.call("threads:setPermissionMode", { threadId: made.threadId, permissionMode: "full" });
    await idle(client, made.threadId);
    expect([existsSync(join(repo, "one")), existsSync(join(repo, "two"))]).toEqual([true, true]);
  });

  it("stops a turn and keeps what it did", async () => {
    await model({ hang: true });
    const client = await open();
    const made = await thread(client, place(repository()));
    const { runId } = await say(client, made.path, "Wait");
    await client.http("POST", `${made.path}/agent/${runId}`);
    const view = await idle(client, made.threadId);
    expect(view.lastRun).toEqual({ outcome: "cancelled" });
    expect((await client.chunks(made.threadId, runId)).at(-1)?.type).toBe("finish");
  });

  it("shows why a turn failed", async () => {
    await model({ fail: "invalid x-api-key" });
    const client = await open();
    const made = await thread(client, place(repository()));
    await say(client, made.path, "Hello");
    const view = await idle(client, made.threadId);
    expect(view.activity).toBe("failed");
    expect(view.lastRun?.issue?.message).toContain("invalid x-api-key");
  });

  it("asks for a key before it starts", async () => {
    const client = await open();
    const made = await thread(client, place(repository()));
    await client.call("keys:set", {});
    await expect(say(client, made.path, "Hello")).rejects.toThrow("Add an Anthropic key for this computer");
  });

  it("keeps the conversation when the app closes during a turn", async () => {
    await model({ text: "First answer." }, { hang: true });
    const dataDir = place(folder());
    const before = await open(dataDir);
    const made = await thread(before, place(repository()));
    await say(before, made.path, "One");
    await idle(before, made.threadId);
    await say(before, made.path, "Two");
    await before.close();

    const after = await open(dataDir);
    const view = await idle(after, made.threadId);
    expect(view.lastRun?.issue?.message).toContain("Send a message to continue");
    const earlier = await after.wait<{ page: StoredMessage[]; isDone: boolean }>(
      "messages:pageEarlierTurns",
      { threadId: made.threadId, paginationOpts: { numItems: 4 } },
      () => true,
    );
    expect(earlier.isDone).toBe(true);
    expect(earlier.page.map(({ role }) => role)).toEqual(["assistant", "user"]);
  });

  it("works in a folder without Git", async () => {
    await model({ tool: "bash", input: { command: "ls" } }, { text: "Empty." });
    const client = await open();
    const made = await thread(client, place(folder()));
    await say(client, made.path, "Look around");
    expect((await idle(client, made.threadId)).lastRun).toEqual({ outcome: "succeeded" });
    const { status } = await client.http<{ status: { isRepo: boolean } }>("GET", `${made.path}?gitStatus=1`);
    expect(status.isRepo).toBe(false);
  });
});

describe("a worktree thread", () => {
  it("leaves the folder alone, names its branch, commits as the user, and cleans up", async () => {
    await model({ tool: "write", input: { path: "hello.txt", content: "Hi\n" } }, { text: "Done." });
    const client = await open();
    const repo = place(repository());
    const made = await thread(client, repo, { place: "worktree", permissionMode: "edits", baseBranch: "main" });
    await say(client, made.path, "Add a greeting");
    const { workDir } = await idle(client, made.threadId);
    expect(existsSync(join(repo, "hello.txt"))).toBe(false);
    expect(existsSync(join(workDir, "hello.txt"))).toBe(true);

    await client.http("POST", made.path, { action: "generate_title", message: "Add a greeting" });
    const named = await idle(client, made.threadId);
    expect([named.title, named.featureBranch]).toEqual(["Add a greeting", "autopr/add-greeting"]);
    expect(gitIn(workDir, "branch", "--show-current")).toBe("autopr/add-greeting");

    await expect(client.http("DELETE", made.path)).rejects.toThrow("uncommitted changes");
    await client.http("POST", made.path, { action: "commit", operationId: "o1" });
    expect(gitIn(workDir, "log", "-1", "--format=%an %s")).toBe("Ada Add a greeting");
    await expect(client.http("POST", made.path, { action: "commit", operationId: "o2" })).rejects.toThrow("There are no changes to commit.");
    const diff = await client.http<{ files: { file: string }[] }>("GET", `${made.path}?branchDiff=1&scope=branch`);
    expect(diff.files.map(({ file }) => file)).toEqual(["hello.txt"]);

    await client.http("DELETE", made.path);
    expect(existsSync(workDir)).toBe(false);
    expect(gitIn(repo, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/autopr/add-greeting\nrefs/heads/main");
  });

  it("pushes the commit it already made when a failed push is tried again", async () => {
    await model({ tool: "write", input: { path: "hello.txt", content: "Hi\n" } }, { text: "Done." });
    const client = await open();
    const repo = place(repository());
    const remote = place(folder());
    gitIn(repo, "remote", "add", "origin", join(remote, "later.git"));
    const made = await thread(client, repo, { place: "worktree", permissionMode: "edits", baseBranch: "main" });
    await say(client, made.path, "Add a greeting");
    const { workDir } = await idle(client, made.threadId);
    const ship = () => client.http("POST", made.path, { action: "commit_push", operationId: "o1", commitMessage: "Add a greeting" });
    await expect(ship()).rejects.toThrow();
    gitIn(remote, "init", "--quiet", "--bare", "later.git");
    await ship();
    const head = gitIn(workDir, "rev-parse", "HEAD");
    expect(gitIn(join(remote, "later.git"), "for-each-ref", "--format=%(objectname)")).toBe(head);
    expect(gitIn(workDir, "log", "-1", "--format=%s")).toBe("Add a greeting");
  });

  it("forks with the files that are not committed yet", async () => {
    await model({ text: "Hello." });
    const client = await open();
    const made = await thread(client, place(repository()), { place: "worktree", baseBranch: "main" });
    await say(client, made.path, "Hi");
    const { workDir } = await idle(client, made.threadId);
    writeFileSync(join(workDir, "draft.txt"), "draft");
    const messages = await client.wait<StoredMessage[]>("messages:listLatestTurn", { threadId: made.threadId }, () => true);
    const fork = await client.call<string>("threads:fork", { threadId: made.threadId, messageId: messages[1]?.messageId });
    const copy = await idle(client, fork);
    expect(copy.workDir).not.toBe(workDir);
    expect(readFileSync(join(copy.workDir, "draft.txt"), "utf8")).toBe("draft");
  });
});
