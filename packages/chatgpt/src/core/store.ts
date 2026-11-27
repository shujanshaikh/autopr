export interface KeyValueStoreUpdate<T> {
  value: T;
  ttlMs?: number;
}

/** Async key/value store the handler persists sessions and rate-limit buckets through. */
export interface KeyValueStore<T> {
  get(key: string): Promise<T | undefined> | T | undefined;
  set(key: string, value: T, options?: { ttlMs?: number }): Promise<void> | void;
  delete(key: string): Promise<void> | void;
  /** Atomically derives and persists a value from the latest stored value. */
  update(
    key: string,
    updater: (current: T | undefined) => KeyValueStoreUpdate<T>,
  ): Promise<T> | T;
}
