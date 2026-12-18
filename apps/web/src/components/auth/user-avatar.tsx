import { cn } from "@autopr/ui/lib/utils";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { useState } from "react";

export function UserAvatar({ className }: { className?: string }) {
  const { user } = useAuth();
  const [failedUrl, setFailedUrl] = useState<string | undefined>();
  const url = user?.profilePictureUrl;
  if (url && failedUrl !== url) {
    return (
      <img
        src={url}
        alt={[user.firstName, user.lastName].filter(Boolean).join(" ") || user.email || "User profile"}
        className={cn("shrink-0 rounded-full border border-border object-cover", className)}
        referrerPolicy="no-referrer"
        onError={() => setFailedUrl(url)}
      />
    );
  }
  return (
    <span className={cn("flex shrink-0 items-center justify-center rounded-full border border-border bg-background font-mono text-[10px] uppercase", className)}>
      {user?.firstName?.[0] ?? user?.email?.[0] ?? "U"}
    </span>
  );
}
