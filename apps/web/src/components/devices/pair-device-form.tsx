import { api } from "@autopr/backend/convex/_generated/api";
import type { Device } from "@autopr/backend/convex/devices";
import { dockPlatformLabel, formatPairingCode, MAX_DEVICE_NAME_LENGTH, normalizePairingCode, PAIRING_CODE_LENGTH } from "@autopr/shared/dock";
import { Button } from "@autopr/ui/components/button";
import { Input } from "@autopr/ui/components/input";
import { Label } from "@autopr/ui/components/label";
import { useMutation } from "@tanstack/react-query";
import { useQuery } from "convex/react";
import { type FormEvent, useState } from "react";

import { fetchJson } from "#/lib/fetch-json";

export function PairDeviceForm({ initialCode = "" }: { initialCode?: string }) {
  const [input, setInput] = useState(() => {
    const code = normalizePairingCode(initialCode);
    return code ? formatPairingCode(code) : initialCode;
  });
  const code = normalizePairingCode(input);
  const unknownCode = !code && input.replace(/[^a-z0-9]/gi, "").length >= PAIRING_CODE_LENGTH;
  const [approvedCode, setApprovedCode] = useState<string>();
  const pairing = useQuery(api.devices.findPairing, code ? { code } : "skip");

  if (code && (pairing?.approved || approvedCode === code)) {
    return (
      <output className="block text-[13px] leading-relaxed text-foreground">
        Approved. Go back to the terminal and confirm the account and device name there.
      </output>
    );
  }

  return (
    <div className="space-y-5">
      <div className="space-y-1.5">
        <Label htmlFor="pairing-code" className="text-[12px] text-muted-foreground">Pairing code</Label>
        <Input
          id="pairing-code"
          autoFocus={!initialCode}
          autoComplete="off"
          spellCheck={false}
          value={input}
          placeholder="ABCD-EFGH"
          className="font-mono tracking-wider uppercase"
          onChange={(event) => setInput(event.target.value)}
        />
        {unknownCode || (code && pairing === null) ? (
          <p role="alert" className="text-[12px] leading-relaxed text-destructive">
            No machine is waiting with this code. Codes last 10 minutes; run autopr dock again for a new one.
          </p>
        ) : null}
      </div>
      {code && pairing ? <ApproveDevice key={code} code={code} machine={pairing.machine} onApproved={() => setApprovedCode(code)} /> : null}
    </div>
  );
}

function ApproveDevice({ code, machine, onApproved }: { code: string; machine: Device["machine"]; onApproved: () => void }) {
  const [name, setName] = useState(() => machine.hostname.replace(/\.(local|lan|home)$/i, "").slice(0, MAX_DEVICE_NAME_LENGTH));
  const [mine, setMine] = useState(false);
  const approve = useMutation({
    mutationFn: () => fetchJson("/api/devices/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, name: name.trim() }),
      errorMessage: "Could not pair the device.",
    }),
    onSuccess: onApproved,
  });

  const ready = mine && name.trim().length > 0 && !approve.isPending;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) approve.mutate();
  };

  return (
    <form onSubmit={submit} className="space-y-5">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-[13px]">
        <dt className="text-muted-foreground">Hostname</dt>
        <dd className="truncate text-right text-foreground">{machine.hostname}</dd>
        <dt className="text-muted-foreground">System</dt>
        <dd className="text-right text-foreground">{dockPlatformLabel(machine.platform)}, {machine.arch}</dd>
      </dl>
      <div className="space-y-1.5">
        <Label htmlFor="device-name" className="text-[12px] text-muted-foreground">Device name</Label>
        <Input id="device-name" value={name} maxLength={MAX_DEVICE_NAME_LENGTH} onChange={(event) => setName(event.target.value)} />
      </div>
      <div className="space-y-2">
        <label className="flex items-start gap-2.5 text-[13px] leading-5 text-foreground">
          <input
            type="checkbox"
            checked={mine}
            onChange={(event) => setMine(event.target.checked)}
            className="mt-0.5 size-4 shrink-0 accent-primary"
          />
          This code is on a machine I am setting up right now
        </label>
        <p className="pl-6.5 text-[12px] leading-relaxed text-muted-foreground">
          Never approve a code someone sent you. Threads can read and change anything that machine's user can.
        </p>
      </div>
      {approve.error ? <p role="alert" className="text-[12px] text-destructive">{approve.error.message}</p> : null}
      <Button type="submit" size="sm" disabled={!ready}>{approve.isPending ? "Approving…" : "Approve"}</Button>
    </form>
  );
}
