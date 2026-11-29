import { Popover, PopoverContent, PopoverTrigger } from "@autopr/ui/components/popover";
import { ChevronDown, Sailboat } from "lucide-react";

import { ghostPickerClassName } from "#/components/new-thread/new-thread-canvas";

export function EnvironmentPicker() {
  return (
    <Popover>
      <PopoverTrigger type="button" aria-label="Sandbox: Boat" className={ghostPickerClassName}>
        <Sailboat className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
        <span className="truncate">Boat</span>
        <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" sideOffset={6} className="w-72 gap-0 p-1.5">
        <div className="px-2.5 py-1">
          <p className="text-[13px] text-foreground">Boat sandbox</p>
          <p className="text-[11px] text-muted-foreground">Every thread boots its own VM on its own branch when you send a prompt.</p>
        </div>
      </PopoverContent>
    </Popover>
  );
}
