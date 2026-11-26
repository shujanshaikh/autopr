import { useSyncExternalStore } from "react"

/** Tracks whether a CSS media query matches; false during server render. */
export function useMediaQuery(query: string) {
  return useSyncExternalStore(
    (onStoreChange) => {
      if (typeof window === "undefined") return () => {}
      const mql = window.matchMedia(query)
      mql.addEventListener("change", onStoreChange)
      return () => mql.removeEventListener("change", onStoreChange)
    },
    () => typeof window !== "undefined" && window.matchMedia(query).matches,
    () => false,
  )
}
