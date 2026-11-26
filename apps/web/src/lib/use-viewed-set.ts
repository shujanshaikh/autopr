import { useEffect, useState } from "react";

function readStoredSet(storageKey: string) {
  if (typeof window === "undefined") return new Set<string>();
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set<string>();
  }
}

/** A set of "viewed" ids kept in localStorage under `storageKey`; storage failures only lose the marks. */
export function useViewedSet(storageKey: string) {
  const [viewed, setViewed] = useState(() => readStoredSet(storageKey));

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify([...viewed]));
    } catch {
      // Private mode or a full quota: keep the marks for this session only.
    }
  }, [storageKey, viewed]);

  return [viewed, setViewed] as const;
}
