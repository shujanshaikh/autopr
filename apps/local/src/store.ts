import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { sanitizeStoppedAssistantParts } from "@autopr/shared/assistant-parts";
import { Clock, Context, Effect, Layer, PubSub, Schema, Semaphore } from "effect";

import { MessageRecord, Project, Thread, type Message } from "./records";

export class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { message: Schema.String }) {}

export type Topic = "projects" | "threads" | "keys" | `thread:${string}` | `messages:${string}`;

const CLOSED_WHILE_RUNNING = "Autopr closed while this turn was running. Send a message to continue.";

const onDisk = <A>(message: string, operation: () => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: (cause) => new StorageError({ message, cause }) });

const isMissing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

const listed = (path: string) => onDisk(`Could not list ${path}`, () => readdir(path).catch((error: unknown) => {
  if (isMissing(error)) return [];
  throw error;
}));

const readJson = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, path: string) =>
  onDisk(`Could not read ${path}`, () => readFile(path, "utf8")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
    Effect.map((value) => [value]),
    Effect.catch((error) => error instanceof StorageError && isMissing(error.cause)
      ? Effect.succeed([])
      : Effect.logWarning(`Set aside a file that could not be read: ${path}`, error).pipe(
          Effect.andThen(Effect.ignore(onDisk(`Could not set aside ${path}`, () => rename(path, `${path}.unreadable`)))),
          Effect.as([]),
        )),
  );

let writes = 0;

const writeJson = (path: string, value: unknown) => onDisk(`Could not save ${path}`, async () => {
  const text = JSON.stringify(value);
  const draft = `${path}.${process.pid}.${writes += 1}.tmp`;
  await writeFile(draft, text, { mode: 0o600 });
  await rename(draft, path);
});

const slot = (index: number) => String(index).padStart(6, "0");

export const makeStore = Effect.fnUntraced(function* (dataDir: string) {
  const threadsDir = join(dataDir, "threads");
  const projectsFile = join(dataDir, "projects.json");
  const threadDir = (threadId: string) => join(threadsDir, basename(threadId));
  const messagesDir = (threadId: string) => join(threadDir(threadId), "messages");
  yield* onDisk("Could not create Autopr's data folder", () => mkdir(threadsDir, { recursive: true, mode: 0o700 }));

  const changes = yield* PubSub.unbounded<Topic>();
  const projects = new Map<string, Project>();
  const threads = new Map<string, Thread>();
  const messages = new Map<string, Message[]>();
  const saving = yield* Semaphore.make(1);

  const publish = (...topics: Topic[]) => Effect.forEach(topics, (topic) => PubSub.publish(changes, topic), { discard: true });
  const saveProjects = Effect.suspend(() => writeJson(projectsFile, [...projects.values()])).pipe(saving.withPermits(1));

  const loadMessages = Effect.fnUntraced(function* (threadId: string) {
    const known = messages.get(threadId);
    if (known) return known;
    const names = (yield* listed(messagesDir(threadId))).filter((name) => name.endsWith(".json")).sort();
    const loaded = (yield* Effect.forEach(names, (name) => readJson(MessageRecord, join(messagesDir(threadId), name)), { concurrency: 8 })).flat();
    const raced = messages.get(threadId);
    if (raced) return raced;
    messages.set(threadId, loaded);
    return loaded;
  });

  const thread = (threadId: string): Effect.Effect<Thread, NotFound> => {
    const found = threads.get(threadId);
    return found ? Effect.succeed(found) : Effect.fail(new NotFound({ message: "This thread is no longer on this computer." }));
  };

  const project = (projectId: string): Effect.Effect<Project, NotFound> => {
    const found = projects.get(projectId);
    return found ? Effect.succeed(found) : Effect.fail(new NotFound({ message: "This folder is no longer in Autopr." }));
  };

  const saveThread = (threadId: string) => Effect.suspend(() => {
    const current = threads.get(threadId);
    return current ? writeJson(join(threadDir(threadId), "thread.json"), current) : Effect.void;
  }).pipe(saving.withPermits(1), Effect.uninterruptible);

  const changeThread = Effect.fnUntraced(function* (threadId: string, change: (thread: Thread) => Partial<Thread>) {
    const current = yield* thread(threadId);
    const next: Thread = { ...current, ...change(current) };
    threads.set(threadId, next);
    yield* publish("threads", `thread:${threadId}`);
    yield* saveThread(threadId);
    return next;
  });

  const putMessage = Effect.fnUntraced(function* (threadId: string, message: Message, announce = true) {
    const all = yield* loadMessages(threadId);
    const at = all.findIndex(({ messageId }) => messageId === message.messageId);
    const index = at < 0 ? all.length : at;
    all[index] = message;
    if (announce) yield* publish(`messages:${threadId}`);
    yield* writeJson(join(messagesDir(threadId), `${slot(index)}.json`), message).pipe(saving.withPermits(1), Effect.uninterruptible);
  });

  const addThread = Effect.fnUntraced(function* (added: Thread, history: readonly Message[] = []) {
    yield* onDisk("Could not create the thread's folder", () => mkdir(messagesDir(added.threadId), { recursive: true, mode: 0o700 }));
    threads.set(added.threadId, added);
    messages.set(added.threadId, []);
    for (const message of history) yield* putMessage(added.threadId, message, false);
    yield* saveThread(added.threadId);
    yield* publish("threads", `thread:${added.threadId}`);
  });

  const removeThread = Effect.fnUntraced(function* (threadId: string) {
    threads.delete(threadId);
    messages.delete(threadId);
    yield* publish("threads", `thread:${threadId}`);
    yield* onDisk("Could not delete the thread's files", () => rm(threadDir(threadId), { recursive: true, force: true })).pipe(saving.withPermits(1));
  });

  const putProject = Effect.fnUntraced(function* (added: Project) {
    projects.set(added.projectId, added);
    yield* publish("projects");
    yield* saveProjects;
  });

  const removeProject = Effect.fnUntraced(function* (projectId: string) {
    projects.delete(projectId);
    yield* publish("projects");
    yield* saveProjects;
  });

  for (const found of (yield* readJson(Schema.Array(Project), projectsFile).pipe(Effect.map((lists) => lists.flat())))) projects.set(found.projectId, found);
  const saved = yield* Effect.forEach(yield* listed(threadsDir), (name) => readJson(Thread, join(threadsDir, name, "thread.json")), { concurrency: 16 });
  for (const found of saved.flat()) threads.set(found.threadId, found);

  const now = yield* Clock.currentTimeMillis;
  for (const { threadId, run, operation } of threads.values()) {
    if (run) {
      const reply = (yield* loadMessages(threadId)).find(({ messageId }) => messageId === run.assistantMessageId);
      if (reply) yield* putMessage(threadId, { ...reply, parts: sanitizeStoppedAssistantParts(reply.parts) });
      yield* changeThread(threadId, () => ({
        run: undefined,
        lastRun: { outcome: "failed", issue: { runId: run.runId, message: CLOSED_WHILE_RUNNING, occurredAt: now } },
      }));
    }
    if (operation?.status === "running") {
      yield* changeThread(threadId, () => ({
        operation: { ...operation, status: "failed", failure: { message: "Autopr closed before this finished.", retryable: true } },
      }));
    }
  }

  return {
    dataDir,
    artifactsDir: (threadId: string) => join(threadDir(threadId), "artifacts"),
    project,
    projects: () => [...projects.values()],
    putProject,
    removeProject,
    thread,
    threads: () => [...threads.values()],
    addThread,
    changeThread,
    removeThread,
    messages: loadMessages,
    putMessage,
    publish,
    subscribe: PubSub.subscribe(changes),
  };
});

export class Store extends Context.Service<Store, Effect.Success<ReturnType<typeof makeStore>>>()("@autopr/local/Store") {
  static readonly layer = (dataDir: string) => Layer.effect(Store, makeStore(dataDir));
}
