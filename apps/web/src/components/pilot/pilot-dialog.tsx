import { api } from "@autopr/backend/convex/_generated/api";
import type { Device } from "@autopr/backend/convex/devices";
import { PILOT_FACES, type PilotFace as Face, DEFAULT_PILOT_FACE, MAX_PILOT_NAME_LENGTH } from "@autopr/shared/pilot";
import { Button } from "@autopr/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@autopr/ui/components/dialog";
import { Input } from "@autopr/ui/components/input";
import { Label } from "@autopr/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@autopr/ui/components/select";
import { cn } from "@autopr/ui/lib/utils";
import { useMutation } from "convex/react";
import { type FormEvent, useState } from "react";

import { useDevices } from "#/lib/devices";
import { PilotFace } from "#/components/pilot/pilot-face";

const CLOUD = "cloud";

export type PilotDialogTarget =
  | { kind: "create"; projectId: string | undefined }
  | { kind: "promote"; threadId: string; projectId: string; title: string };

function initialPilotName(target: PilotDialogTarget | null) {
  return target?.kind === "promote" ? target.title.slice(0, MAX_PILOT_NAME_LENGTH) : "";
}

export function PilotDialog({
  target: requestedTarget,
  projects,
  onClose,
  onDone,
}: {
  target: PilotDialogTarget | null;
  projects: ReadonlyArray<{ projectId: string; repoFullName: string }>;
  onClose: () => void;
  onDone: (pilot: { projectId: string; threadId: string }) => void;
}) {
  const createPilot = useMutation(api.pilots.create);
  const promoteThread = useMutation(api.pilots.promote);
  const [target, setTarget] = useState(requestedTarget);
  const [name, setName] = useState(() => initialPilotName(requestedTarget));
  const [face, setFace] = useState<Face>(DEFAULT_PILOT_FACE);
  const [projectId, setProjectId] = useState(requestedTarget?.projectId);
  const devices = useDevices();
  const [deviceId, setDeviceId] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (requestedTarget && requestedTarget !== target) {
    setTarget(requestedTarget);
    setName(initialPilotName(requestedTarget));
    setFace(DEFAULT_PILOT_FACE);
    setProjectId(requestedTarget.projectId);
    setDeviceId(undefined);
    setError(null);
  }

  const selectedProjectId = projects.some((project) => project.projectId === projectId)
    ? projectId
    : projects[0]?.projectId;
  const trimmedName = name.trim();
  const canSubmit = Boolean(trimmedName) && !saving && (target?.kind === "promote" || Boolean(selectedProjectId));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!target || !canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      if (target.kind === "promote") {
        await promoteThread({ threadId: target.threadId, name: trimmedName, face });
        onDone({ projectId: target.projectId, threadId: target.threadId });
      } else if (selectedProjectId) {
        const threadId = await createPilot({ projectId: selectedProjectId, name: trimmedName, face, deviceId });
        onDone({ projectId: selectedProjectId, threadId });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the Pilot.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={Boolean(requestedTarget)} onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-[400px] gap-0 p-0">
        <form onSubmit={(event) => void submit(event)}>
          <DialogHeader className="gap-1.5 px-5 pb-4 pt-5">
            <DialogTitle className="text-[15px]">{target?.kind === "promote" ? "Promote to Pilot" : "New Pilot"}</DialogTitle>
            <DialogDescription className="text-[13px] leading-relaxed">
              A Pilot runs a crew of threads for one area or feature and tells you only what needs you.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 px-5 pb-5">
            <div className="flex items-end gap-3">
              <PilotFace face={face} name={trimmedName || "Pilot"} className="size-9 rounded-[10px]" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <Label htmlFor="pilot-name" className="text-[12px] text-muted-foreground">Name</Label>
                <Input
                  id="pilot-name"
                  autoFocus
                  value={name}
                  maxLength={MAX_PILOT_NAME_LENGTH}
                  placeholder="Mobile"
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            </div>

            <fieldset className="space-y-1.5">
              <legend className="text-[12px] text-muted-foreground">Face</legend>
              <div className="flex flex-wrap gap-1.5">
                {PILOT_FACES.map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-label={option}
                    aria-pressed={face === option}
                    onClick={() => setFace(option)}
                    className={cn(
                      "inline-flex size-9 items-center justify-center rounded-[10px] border border-transparent outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/45",
                      face === option && "border-border bg-muted",
                    )}
                  >
                    <PilotFace face={option} name={trimmedName || "Pilot"} className="size-6 rounded-[7px]" />
                  </button>
                ))}
              </div>
            </fieldset>

            {target?.kind === "create" ? (
              <div className="space-y-1.5">
                <Label className="text-[12px] text-muted-foreground">Project</Label>
                <Select value={selectedProjectId ?? ""} onValueChange={(value) => setProjectId(value ?? undefined)}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Choose a project">
                      {projects.find((project) => project.projectId === selectedProjectId)?.repoFullName}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {projects.map((project) => (
                      <SelectItem key={project.projectId} value={project.projectId}>{project.repoFullName}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[12px] leading-relaxed text-muted-foreground">
                  The Pilot takes crew threads only from this project.
                </p>
                {devices?.length ? <MachineSelect devices={devices} deviceId={deviceId} onDeviceChange={setDeviceId} /> : null}
              </div>
            ) : (
              <p className="text-[12px] leading-relaxed text-muted-foreground">
                The thread keeps its history, machine, and pull request, and takes the Pilot's name.
              </p>
            )}

            {error ? <p className="text-[12px] text-destructive" role="alert">{error}</p> : null}
          </div>

          <DialogFooter className="flex-row justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={!canSubmit}>
              {target?.kind === "promote" ? (saving ? "Promoting…" : "Promote") : saving ? "Creating…" : "Create Pilot"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MachineSelect({
  devices,
  deviceId,
  onDeviceChange,
}: {
  devices: ReadonlyArray<Device>;
  deviceId: string | undefined;
  onDeviceChange: (deviceId: string | undefined) => void;
}) {
  return (
    <div className="space-y-1.5 pt-2.5">
      <Label className="text-[12px] text-muted-foreground">Machine</Label>
      <Select value={deviceId ?? CLOUD} onValueChange={(value) => onDeviceChange(value && value !== CLOUD ? value : undefined)}>
        <SelectTrigger className="w-full" aria-label="Machine">
          <SelectValue>{devices.find((device) => device.deviceId === deviceId)?.name ?? "Cloud"}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={CLOUD}>Cloud</SelectItem>
          {devices.map((device) => (
            <SelectItem key={device.deviceId} value={device.deviceId}>
              {device.name}{device.online ? "" : " (offline)"}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
