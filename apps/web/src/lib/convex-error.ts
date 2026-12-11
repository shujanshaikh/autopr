import { ConvexError } from "convex/values";

export function convexErrorMessage(error: unknown, fallback = "Something went wrong.") {
  if (error instanceof ConvexError) {
    const data: unknown = error.data;
    if (data && typeof data === "object" && "message" in data && typeof data.message === "string") return data.message;
    return fallback;
  }
  return error instanceof Error && !error.message.startsWith("[CONVEX ") ? error.message : fallback;
}
