import { createFileRoute } from "@tanstack/react-router";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";

import { AuthGate } from "#/components/auth-gate";
import { PairDeviceForm } from "#/components/devices/pair-device-form";

export const Route = createFileRoute("/devices/pair")({
  validateSearch: (search: Record<string, unknown>): { code?: string } =>
    typeof search.code === "string" ? { code: search.code } : {},
  component: PairDevicePage,
});

function PairDevicePage() {
  const { code } = Route.useSearch();
  return (
    <AuthGate>
      <PairDevice code={code} />
    </AuthGate>
  );
}

function PairDevice({ code }: { code: string | undefined }) {
  const { user } = useAuth();
  return (
    <main className="flex min-h-dvh items-start justify-center bg-background px-5 py-16 sm:items-center">
      <div className="w-full max-w-sm">
        <h1 className="text-xl font-medium tracking-tight text-foreground">Pair a device</h1>
        <p className="mt-1 mb-7 text-[13px] leading-relaxed text-muted-foreground">
          {user?.email ? `It joins ${user.email}, and only your threads run on it.` : "Only your threads run on it."}
        </p>
        <PairDeviceForm initialCode={code} />
      </div>
    </main>
  );
}
