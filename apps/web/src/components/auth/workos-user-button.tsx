import { Button } from "@autopr/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { CircleHelp, Contrast, Folder, LogOut, Sailboat, Settings, Sparkle } from "@autopr/ui/components/icons";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { useTheme } from "next-themes";

import { UserAvatar } from "#/components/auth/user-avatar";
import type { SettingsTab } from "#/components/settings/settings-tab";
import { MODE_OPTIONS } from "#/lib/palette";
import { signOutOfDevice } from "#/lib/sign-out";
import { SOURCE_URL } from "#/lib/source-url";

const ITEM = "gap-2.5 rounded-md px-2 py-1.5 text-[13px]";
const ICON = "size-4 text-muted-foreground";
const SUB_TRIGGER = `${ITEM} [&>svg:last-child]:size-3.5 [&>svg:last-child]:text-muted-foreground`;
const SEPARATOR = "mx-0 my-1 bg-foreground/10";
const SUBMENU = "w-44 rounded-[var(--radius-xl)] p-1 shadow-lg";

const SETTINGS_LINKS = [
  { tab: "projects", label: "Projects", Icon: Folder },
  { tab: "models", label: "Models", Icon: Sparkle },
  { tab: "sandboxes", label: "Sandboxes", Icon: Sailboat },
] as const;

export function WorkOSUserButton({
  className,
  onOpenSettings,
}: {
  className?: string;
  onOpenSettings: (tab: SettingsTab) => void;
}) {
  const { signOut } = useAuth();
  const { theme, setTheme } = useTheme();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="Open user menu"
        render={<Button type="button" variant="ghost" size="icon" className={className} />}
      >
        <UserAvatar className="size-7" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" sideOffset={8} className="w-56 rounded-[var(--radius-xl)] p-1 shadow-lg">
        <DropdownMenuItem className={ITEM} onClick={() => onOpenSettings("general")}>
          <Settings className={ICON} aria-hidden="true" />
          Settings
          <kbd className="ml-auto font-sans text-xs text-muted-foreground" aria-hidden="true">⌘,</kbd>
        </DropdownMenuItem>
        {SETTINGS_LINKS.map(({ tab, label, Icon }) => (
          <DropdownMenuItem key={tab} className={ITEM} onClick={() => onOpenSettings(tab)}>
            <Icon className={ICON} aria-hidden="true" />
            {label}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={SUB_TRIGGER}>
            <Contrast className={ICON} aria-hidden="true" />
            Appearance
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className={SUBMENU}>
            <DropdownMenuRadioGroup value={theme ?? "dark"} onValueChange={setTheme}>
              {MODE_OPTIONS.map((option) => (
                <DropdownMenuRadioItem key={option.value} value={option.value} className={ITEM}>
                  {option.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator className={SEPARATOR} />
            <DropdownMenuItem className={ITEM} onClick={() => onOpenSettings("appearance")}>
              All themes
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={SUB_TRIGGER}>
            <CircleHelp className={ICON} aria-hidden="true" />
            Support
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className={SUBMENU}>
            <DropdownMenuItem className={ITEM} render={<a href={`${SOURCE_URL}/issues/new`} target="_blank" rel="noreferrer" />}>
              Report an issue
            </DropdownMenuItem>
            <DropdownMenuItem className={ITEM} render={<a href={SOURCE_URL} target="_blank" rel="noreferrer" />}>
              View on GitHub
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator className={SEPARATOR} />
        <DropdownMenuItem className={ITEM} variant="destructive" onClick={() => void signOutOfDevice(signOut)}>
          <LogOut aria-hidden="true" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
