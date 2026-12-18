import { Button } from "@autopr/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { LogOut } from "@autopr/ui/components/icons";

import { UserAvatar } from "#/components/auth/user-avatar";

export function WorkOSUserButton({ className }: { className?: string }) {
  const { signOut, user } = useAuth();
  const displayName = [user?.firstName, user?.lastName].filter(Boolean).join(" ");

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon" className={className} />}>
        <span className="sr-only">Open user menu</span>
        <UserAvatar className="size-7" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="space-y-1">
            <span className="block font-medium text-foreground">{displayName || "Account"}</span>
            {user?.email ? <span className="block truncate text-muted-foreground">{user.email}</span> : null}
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => void signOut({ returnTo: "/" })}>
          <LogOut className="size-3.5" aria-hidden="true" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
