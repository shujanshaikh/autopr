import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { useNavigate } from "@tanstack/react-router";
import { Check, ChevronDown, Cloud, Laptop, Plus } from "lucide-react";
import type { ReactNode } from "react";

import { ghostPickerClassName } from "#/components/new-thread/new-thread-canvas";
import { useDeviceChoice } from "#/lib/devices";

export function MachinePicker({
  repoFullName,
  deviceId,
  onDeviceChange,
}: {
  repoFullName: string | undefined;
  deviceId: string | undefined;
  onDeviceChange: (deviceId: string | undefined) => void;
}) {
  const navigate = useNavigate();
  const { devices, selected } = useDeviceChoice(deviceId, onDeviceChange);
  const SelectedIcon = selected ? Laptop : Cloud;
  const label = selected?.name ?? "Cloud";
  const repo = repoFullName?.toLowerCase();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<button type="button" aria-label={`Machine, currently ${label}`} className={`${ghostPickerClassName} max-w-56`} />}
      >
        <SelectedIcon className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="start" sideOffset={6} className="w-[min(20rem,calc(100vw-2rem))] p-1">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="px-2.5 pt-1.5 pb-1 text-[11px] font-normal text-muted-foreground">Run on</DropdownMenuLabel>
          <MachineItem icon={<Cloud />} name="Cloud" checked={!selected} onSelect={() => onDeviceChange(undefined)} />
          {devices?.map((device) => (
            <MachineItem
              key={device.deviceId}
              icon={<Laptop />}
              name={device.name}
              detail={device.online ? device.repositories.find(({ fullName }) => fullName.toLowerCase() === repo)?.path : "Offline"}
              checked={device === selected}
              onSelect={() => onDeviceChange(device.deviceId)}
            />
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="gap-2.5 px-2.5 text-[13px] text-muted-foreground"
          onClick={() => void navigate({ to: ".", search: (current) => ({ ...current, settings: "devices" }) })}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          Pair a device
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function MachineItem({
  icon,
  name,
  detail,
  checked,
  onSelect,
}: {
  icon: ReactNode;
  name: string;
  detail?: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem onClick={onSelect} className="gap-2.5 px-2.5 text-[13px] [&>svg]:size-3.5 [&>svg]:text-muted-foreground">
      {icon}
      <span className="max-w-[60%] shrink-0 truncate">{name}</span>
      <span className="min-w-0 flex-1 truncate text-left text-muted-foreground [direction:rtl]" title={detail}><bdi>{detail}</bdi></span>
      {checked ? <Check className="text-foreground!" aria-label="Selected" /> : null}
    </DropdownMenuItem>
  );
}
