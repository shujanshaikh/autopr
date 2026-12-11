import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { threadApi } from "@autopr/shared/web-api";
import { Button } from "@autopr/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@autopr/ui/components/dialog";
import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "@autopr/ui/components/dropdown-menu";
import { useMutation as useReactMutation } from "@tanstack/react-query";
import { useMutation, useQuery } from "convex/react";
import { Cloud } from "lucide-react";
import { type ReactNode, useMemo } from "react";

import { convexErrorMessage } from "#/lib/convex-error";
import { ThreadDeviceContext, useDevices } from "#/lib/devices";
import { fetchJson } from "#/lib/fetch-json";

export function ThreadDeviceProvider({
  thread,
  children,
}: {
  thread: Pick<Doc<"threads">, "deviceId" | "parentThreadId" | "subagent"> | null | undefined;
  children: ReactNode;
}) {
  const ownerId = thread?.parentThreadId ?? thread?.subagent?.machineThreadId;
  const owner = useQuery(api.threads.get, ownerId ? { threadId: ownerId } : "skip");
  const deviceId = (ownerId ? owner : thread)?.deviceId;
  const devices = useDevices(Boolean(deviceId));
  const device = devices?.find((candidate) => candidate.deviceId === deviceId);
  const name = device?.name ?? (devices ? "Unpaired device" : "Your device");
  const online = device?.online ?? true;
  const value = useMemo(() => deviceId ? { name, online } : undefined, [deviceId, name, online]);
  return <ThreadDeviceContext value={value}>{children}</ThreadDeviceContext>;
}

export function ThreadDeviceItems({ deviceId, onMoveToCloud }: { deviceId: string; onMoveToCloud: () => void }) {
  const devices = useDevices();
  const device = devices?.find((candidate) => candidate.deviceId === deviceId);
  if (!devices) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuLabel className="truncate px-2.5 pt-1.5 pb-1 text-[11px] font-normal text-muted-foreground">
          {device ? `Runs on ${device.name}${device.online ? "" : ", offline"}` : "Runs on a device that is no longer paired"}
        </DropdownMenuLabel>
        <DropdownMenuItem onClick={onMoveToCloud} className="gap-2.5 px-2.5">
          <Cloud className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="flex-1">Continue on cloud</span>
        </DropdownMenuItem>
      </DropdownMenuGroup>
    </>
  );
}

export function MoveToCloudDialog({
  projectId,
  threadId,
  activeRunId,
  open,
  onOpenChange,
}: {
  projectId: string;
  threadId: string;
  activeRunId: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const moveToCloud = useMutation(api.threads.moveToCloud);
  const move = useReactMutation({
    mutationFn: async () => {
      if (activeRunId) {
        await fetchJson(threadApi(projectId, threadId, `/agent/${activeRunId}`), {
          method: "POST",
          errorMessage: "Could not stop the work on this thread.",
        });
      }
      await moveToCloud({ threadId });
    },
    onSuccess: () => onOpenChange(false),
  });
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!move.isPending) onOpenChange(next); }}>
      <DialogContent className="max-w-[400px]">
        <DialogHeader>
          <DialogTitle className="text-[15px]">Continue on cloud?</DialogTitle>
          <DialogDescription className="text-[13px] leading-relaxed">
            The next message starts a cloud machine from this thread's pushed branch. Work that was not pushed stays in the worktree on the device.
            {activeRunId ? " The turn that is running now stops." : ""}
          </DialogDescription>
        </DialogHeader>
        {move.error ? <p role="alert" className="text-[12px] text-destructive">{convexErrorMessage(move.error, "Could not move this thread.")}</p> : null}
        <DialogFooter className="flex-row justify-end gap-2">
          <Button type="button" variant="outline" size="sm" disabled={move.isPending} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="button" size="sm" disabled={move.isPending} onClick={() => move.mutate()}>{move.isPending ? "Moving…" : "Continue on cloud"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
