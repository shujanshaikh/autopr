/** Options for convex/nextjs calls from Trigger.dev tasks, which have no Next.js environment. */
export function convexOptions() {
  const url = process.env.VITE_CONVEX_URL;
  if (!url) {
    throw new Error("Missing VITE_CONVEX_URL in the Trigger.dev environment");
  }
  return { url };
}
