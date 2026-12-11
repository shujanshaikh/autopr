import { api } from "@autopr/backend/convex/_generated/api";
import type { Device } from "@autopr/backend/convex/devices";
import { MAX_DEVICE_NAME_LENGTH } from "@autopr/shared/dock";
import { Button } from "@autopr/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@autopr/ui/components/dialog";
import { Input } from "@autopr/ui/components/input";
import { cn } from "@autopr/ui/lib/utils";
import { useMutation as useReactMutation } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { Check, ChevronLeft, ChevronRight, Copy, Laptop } from "lucide-react";
import { type FormEvent, useState } from "react";

import { PairDeviceForm } from "#/components/devices/pair-device-form";
import { SettingsRow, SettingsSection } from "#/components/settings/settings-section";
import { convexErrorMessage } from "#/lib/convex-error";
import { machineDescription, useDevices } from "#/lib/devices";

export function SettingsDevices() {
  const devices = useDevices();
  const [openDeviceId, setOpenDeviceId] = useState<string>();
  const [pairing, setPairing] = useState(false);
  const openDevice = devices?.find((device) => device.deviceId === openDeviceId);

  if (openDevice) return <DeviceDetails key={openDevice.deviceId} device={openDevice} onBack={() => setOpenDeviceId(undefined)} />;

  return (
    <div className="flex flex-col gap-8">
      {devices?.length ? (
        <SettingsSection title="Your devices">
          {devices.map((device) => (
            <button
              key={device.deviceId}
              type="button"
              onClick={() => setOpenDeviceId(device.deviceId)}
              className="flex min-h-14 w-full items-center gap-4 px-4 py-3 text-left outline-none transition-colors hover:bg-foreground/[0.03] focus-visible:bg-foreground/[0.05]"
            >
              <Laptop className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-foreground">{device.name}</span>
                <span className="mt-0.5 block truncate text-xs leading-5 text-muted-foreground">{machineDescription(device.machine)}</span>
              </span>
              <Presence device={device} />
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          ))}
        </SettingsSection>
      ) : null}

      <SettingsSection title="Add a device">
        <InstallCommand label="macOS and Linux" command={(origin) => `curl -fsSL ${origin}/dock/install.sh | sh`} />
        <InstallCommand label="Windows PowerShell" command={(origin) => `irm ${origin}/dock/install.ps1 | iex`} />
        <SettingsRow label="Pair a device" description="Run autopr dock on the machine, then enter the code it shows.">
          <Button type="button" variant="outline" size="sm" onClick={() => setPairing(true)}>Enter code</Button>
        </SettingsRow>
      </SettingsSection>

      <Dialog open={pairing} onOpenChange={setPairing}>
        <DialogContent className="max-w-[400px]">
          <DialogHeader>
            <DialogTitle className="text-[15px]">Pair a device</DialogTitle>
            <DialogDescription className="text-[13px] leading-relaxed">
              Run autopr dock on the machine and type the code it shows.
            </DialogDescription>
          </DialogHeader>
          <PairDeviceForm />
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Presence({ device }: { device: Device }) {
  return (
    <span className="flex shrink-0 items-center gap-2 text-[13px] text-muted-foreground">
      <span className={cn("size-1.5 rounded-full", device.online ? "bg-[color:var(--framer-success)]" : "bg-muted-foreground/50")} aria-hidden="true" />
      {device.online ? "Connected" : "Offline"}
    </span>
  );
}

function InstallCommand({ label, command }: { label: string; command: (origin: string) => string }) {
  const [copied, setCopied] = useState(false);
  const text = command(window.location.origin);
  const copy = () => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => undefined);
  const Icon = copied ? Check : Copy;
  return (
    <SettingsRow label={label} description={<code className="font-mono text-[11.5px] break-all">{text}</code>}>
      <Button type="button" variant="ghost" size="icon" aria-label={`Copy the ${label} command`} onClick={copy}>
        <Icon className="size-3.5" aria-hidden="true" />
      </Button>
    </SettingsRow>
  );
}

const lastConnected = (device: Device) => device.lastConnectedAt
  ? new Date(device.lastConnectedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
  : "Never";

function DeviceDetails({ device, onBack }: { device: Device; onBack: () => void }) {
  const [revoking, setRevoking] = useState(false);
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-4">
        <button
          type="button"
          onClick={onBack}
          className="-ml-1 flex w-fit items-center gap-1 rounded-md text-[13px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
          All devices
        </button>
        <DeviceName device={device} />
      </div>

      <SettingsSection title="Status">
        <SettingsRow label="Presence"><Presence device={device} /></SettingsRow>
        <SettingsRow label="Last connected">
          <span className="text-[13px] text-muted-foreground">{lastConnected(device)}</span>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="Linked repositories">
        {device.repositories.length > 0 ? device.repositories.map(({ fullName, path }) => (
          <SettingsRow key={path} label={fullName} description={<span className="font-mono text-[11.5px] break-all">{path}</span>} />
        )) : (
          <SettingsRow label="None" description="Link your clones with autopr dock --dir <path>. Other repositories are cloned when a thread needs them." />
        )}
      </SettingsSection>

      <SettingsSection title="Access">
        <SettingsRow label="Revoke device" description="Unpairs this machine. Its threads stop until you move them to the cloud.">
          <Button type="button" variant="destructive" size="sm" onClick={() => setRevoking(true)}>Revoke device</Button>
        </SettingsRow>
      </SettingsSection>
      <RevokeDialog device={device} open={revoking} onOpenChange={setRevoking} />
    </div>
  );
}

function DeviceName({ device }: { device: Device }) {
  const rename = useMutation(api.devices.rename);
  const [name, setName] = useState(device.name);
  const save = useReactMutation({ mutationFn: () => rename({ deviceId: device.deviceId, name: name.trim() }) });
  const changed = name.trim().length > 0 && name.trim() !== device.name;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (changed) save.mutate();
  };
  return (
    <form onSubmit={submit}>
      <div className="flex items-center gap-2">
        <Input aria-label="Device name" value={name} maxLength={MAX_DEVICE_NAME_LENGTH} onChange={(event) => setName(event.target.value)} />
        <Button type="submit" size="sm" variant="outline" disabled={!changed || save.isPending}>Rename</Button>
      </div>
      <p className="mt-2 text-[13px] text-muted-foreground">{machineDescription(device.machine)}</p>
      {save.error ? <p role="alert" className="mt-1 text-xs text-destructive">{convexErrorMessage(save.error, "Could not rename the device.")}</p> : null}
    </form>
  );
}

function RevokeDialog({ device, open, onOpenChange }: { device: Device; open: boolean; onOpenChange: (open: boolean) => void }) {
  const revokeDevice = useMutation(api.devices.revoke);
  const revoke = useReactMutation({ mutationFn: () => revokeDevice({ deviceId: device.deviceId }) });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[400px]">
        <DialogHeader>
          <DialogTitle className="text-[15px] [overflow-wrap:anywhere]">Revoke {device.name}?</DialogTitle>
          <DialogDescription className="text-[13px] leading-relaxed">
            Work running on it stops now. Worktrees stay on the machine, and the next autopr dock run asks to pair again.
          </DialogDescription>
        </DialogHeader>
        {revoke.error ? <p role="alert" className="text-[12px] text-destructive">{convexErrorMessage(revoke.error, "Could not revoke the device.")}</p> : null}
        <DialogFooter className="flex-row justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="button" variant="destructive" size="sm" disabled={revoke.isPending} onClick={() => revoke.mutate()}>Revoke device</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
