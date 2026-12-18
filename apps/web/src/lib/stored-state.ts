export type StoredState<T> = {
  initial: T;
  read: () => T;
  update: (patch: Partial<T>) => void;
  subscribe: (listener: () => void) => () => void;
};

export function createStoredState<T extends object>(
  storageKey: string,
  parse: (stored: Partial<Record<keyof T, unknown>>) => T,
  onChange?: () => void,
): StoredState<T> {
  const initial = parse({});
  const listeners = new Set<() => void>();
  let current: T | undefined;

  const read = () => {
    if (typeof window === "undefined") return initial;
    if (current === undefined) {
      try {
        const stored: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "{}");
        current = parse(stored && typeof stored === "object" ? stored : {});
      } catch {
        current = initial;
      }
    }
    return current;
  };
  const notify = () => {
    onChange?.();
    for (const listener of listeners) listener();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.key !== storageKey && event.key !== null) return;
      current = undefined;
      notify();
    });
  }

  return {
    initial,
    read,
    update: (patch) => {
      current = { ...read(), ...patch };
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(current));
      } catch {}
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
