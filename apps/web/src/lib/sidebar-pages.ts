import type { SidebarPage } from "@autopr/backend/convex/lib/userPreferences";
import { Drive, GitPullRequest, type IconComponent } from "@autopr/ui/components/icons";

export const SIDEBAR_PAGE_DISPLAY = {
  pulls: { label: "Pull requests", Icon: GitPullRequest },
  drive: { label: "Drive", Icon: Drive },
} satisfies Record<SidebarPage, { label: string; Icon: IconComponent }>;
