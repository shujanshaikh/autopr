import { v, type Infer } from "convex/values";

const sidebarPageValidator = v.union(v.literal("pulls"), v.literal("drive"));
const enterBehaviorValidator = v.union(v.literal("queue"), v.literal("interrupt"), v.literal("newline"));
const sendBehaviorValidator = v.union(v.literal("queue"), v.literal("interrupt"));
const sandboxRetentionDaysValidator = v.union(v.literal(7), v.literal(14), v.literal(30));

export const userPreferencesValidator = v.object({
  sidebarPages: v.array(sidebarPageValidator),
  sidebarPagesAtTop: v.boolean(),
  scrollMessagesToTop: v.boolean(),
  enterBehavior: enterBehaviorValidator,
  modEnterBehavior: sendBehaviorValidator,
  altEnterBehavior: sendBehaviorValidator,
  sandboxRetentionDays: sandboxRetentionDaysValidator,
});

export const userPreferencesPatchFields = {
  sidebarPages: v.optional(v.array(sidebarPageValidator)),
  sidebarPagesAtTop: v.optional(v.boolean()),
  scrollMessagesToTop: v.optional(v.boolean()),
  enterBehavior: v.optional(enterBehaviorValidator),
  modEnterBehavior: v.optional(sendBehaviorValidator),
  altEnterBehavior: v.optional(sendBehaviorValidator),
  sandboxRetentionDays: v.optional(sandboxRetentionDaysValidator),
};

export type UserPreferences = Infer<typeof userPreferencesValidator>;
export type SidebarPage = Infer<typeof sidebarPageValidator>;
export type EnterBehavior = Infer<typeof enterBehaviorValidator>;
export type SendBehavior = Infer<typeof sendBehaviorValidator>;
export type SandboxRetentionDays = Infer<typeof sandboxRetentionDaysValidator>;

export const SIDEBAR_PAGES: readonly SidebarPage[] = ["pulls", "drive"];

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  sidebarPages: ["pulls"],
  sidebarPagesAtTop: false,
  scrollMessagesToTop: true,
  enterBehavior: "queue",
  modEnterBehavior: "interrupt",
  altEnterBehavior: "queue",
  sandboxRetentionDays: 30,
};

export function userPreferencesFrom(row: Partial<UserPreferences> | null | undefined): UserPreferences {
  return {
    sidebarPages: row?.sidebarPages ?? DEFAULT_USER_PREFERENCES.sidebarPages,
    sidebarPagesAtTop: row?.sidebarPagesAtTop ?? DEFAULT_USER_PREFERENCES.sidebarPagesAtTop,
    scrollMessagesToTop: row?.scrollMessagesToTop ?? DEFAULT_USER_PREFERENCES.scrollMessagesToTop,
    enterBehavior: row?.enterBehavior ?? DEFAULT_USER_PREFERENCES.enterBehavior,
    modEnterBehavior: row?.modEnterBehavior ?? DEFAULT_USER_PREFERENCES.modEnterBehavior,
    altEnterBehavior: row?.altEnterBehavior ?? DEFAULT_USER_PREFERENCES.altEnterBehavior,
    sandboxRetentionDays: row?.sandboxRetentionDays ?? DEFAULT_USER_PREFERENCES.sandboxRetentionDays,
  };
}

export function orderedSidebarPages(pages: readonly SidebarPage[]) {
  return SIDEBAR_PAGES.filter((page) => pages.includes(page));
}
