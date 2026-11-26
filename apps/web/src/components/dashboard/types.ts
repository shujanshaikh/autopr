import type { Doc } from "@autopr/backend/convex/_generated/dataModel";

export type GithubRepository = {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  private: boolean;
  htmlUrl: string;
  cloneUrl: string;
  defaultBranch: string;
  updatedAt?: string;
};

export function statusStyles(status: Doc<"projects">["sandboxStatus"]) {
  if (status === "ready") {
    return {
      label: "text-primary",
      dot: "bg-primary",
      border: "border-l-primary/40",
    };
  }
  if (status === "failed") {
    return {
      label: "text-destructive",
      dot: "bg-destructive",
      border: "border-l-destructive/40",
    };
  }
  return {
    label: "text-muted-foreground",
    dot: "bg-muted-foreground/60",
    border: "border-l-border",
  };
}
