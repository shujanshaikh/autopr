import { createFileRoute } from "@tanstack/react-router";

import { AuthGate } from "#/components/auth-gate";
import { LatestProjectEntry } from "#/components/latest-project-entry";

function Dashboard() {
  return (
    <AuthGate>
      <LatestProjectEntry />
    </AuthGate>
  );
}

export const Route = createFileRoute("/dashboard")({ component: Dashboard });
