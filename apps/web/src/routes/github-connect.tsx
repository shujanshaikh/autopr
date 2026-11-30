import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/github-connect")({
  beforeLoad: () => {
    throw redirect({ href: "/api/github/authorize", reloadDocument: true });
  },
});
