import type { ReactNode } from "react";

export function SettingsSection({ title, description, action, children }: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-2.5">
      <div className="flex items-end gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-[13px] font-medium text-foreground">{title}</h2>
          {description ? <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{description}</p> : null}
        </div>
        {action}
      </div>
      <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70 bg-card/40">
        {children}
      </div>
    </section>
  );
}

export function SettingsRow({
  label,
  description,
  icon,
  children,
}: {
  label: string;
  icon?: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-14 items-center gap-4 px-4 py-3">
      {icon}
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-foreground">{label}</p>
        {description ? <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{description}</p> : null}
      </div>
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </div>
  );
}
