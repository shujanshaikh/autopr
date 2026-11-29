import type { SidebarPage } from "@autopr/backend/convex/lib/userPreferences";
import { GitPullRequest, HardDrive, Receipt, type LucideIcon } from "lucide-react";

export const SIDEBAR_PAGE_DISPLAY = {
  pulls: { label: "Pull requests", Icon: GitPullRequest },
  drive: { label: "Drive", Icon: HardDrive },
  usage: { label: "Usage", Icon: Receipt },
} satisfies Record<SidebarPage, { label: string; Icon: LucideIcon }>;
