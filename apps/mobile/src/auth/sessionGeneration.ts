import type { MobileSession } from "../types";

/**
 * Serializes session writes so the generation check and the write are atomic:
 * a write is executed only if its generation is still current once all writes
 * queued ahead of it have settled, so a stale flow can never overwrite the
 * persisted state of a newer authentication flow.
 */
export function createSessionPersister(options: {
  currentGeneration: () => number;
  persist: (session: MobileSession | null) => Promise<void>;
}) {
  let queue: Promise<void> = Promise.resolve();
  return (session: MobileSession | null, generation: number): Promise<void> => {
    const write = queue.then(async () => {
      if (generation !== options.currentGeneration()) return;
      await options.persist(session);
    });
    // Keep the chain alive for later writes even if this one rejects.
    queue = write.catch(() => undefined);
    return write;
  };
}
