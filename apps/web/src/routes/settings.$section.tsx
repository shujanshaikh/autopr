import { createFileRoute } from "@tanstack/react-router";

// Redirected by the parent /settings route.
export const Route = createFileRoute("/settings/$section")({});
