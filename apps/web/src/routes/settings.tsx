import { createFileRoute, redirect } from "@tanstack/react-router";

import { DEFAULT_SETTINGS_TAB, isSettingsTab } from "#/components/settings/settings-workspace";

export const Route = createFileRoute("/settings")({
  beforeLoad: ({ location }) => {
    const section = location.pathname.split("/")[2];
    throw redirect({
      to: "/dashboard",
      search: { settings: isSettingsTab(section) ? section : DEFAULT_SETTINGS_TAB },
      replace: true,
    });
  },
});
