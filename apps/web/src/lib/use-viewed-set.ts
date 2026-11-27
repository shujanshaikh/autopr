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

export function useViewedSet(storageKey: string) {
  const [viewed, setViewed] = useState(() => readStoredSet(storageKey));

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify([...viewed]));
    } catch {
    }
  }, [storageKey, viewed]);

  return [viewed, setViewed] as const;
}
