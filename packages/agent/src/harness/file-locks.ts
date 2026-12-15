import { Effect, Semaphore } from "effect";

export type FileLocks = <A, E, R>(path: string, change: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

export function makeFileLocks(): FileLocks {
  const locks = new Map<string, Semaphore.Semaphore>();
  return (path, change) => Effect.suspend(() => {
    const lock = locks.get(path) ?? Semaphore.makeUnsafe(1);
    locks.set(path, lock);
    return lock.withPermit(change);
  });
}
