import { api } from "@autopr/backend/convex/_generated/api";
import type { Id } from "@autopr/backend/convex/_generated/dataModel";
import { DRIVE_INSTRUCTIONS_FILE, formatDriveBytes } from "@autopr/shared/drive";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import { formatSkillFile } from "@autopr/shared/skills";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@autopr/ui/components/select";
import { cn } from "@autopr/ui/lib/utils";
import { Link, useSearch } from "@tanstack/react-router";
import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import {
  ChevronRight,
  Download,
  FileText,
  Folder,
  History,
  MoreHorizontal,
  RotateCcw,
  ScrollText,
  Trash2,
  Upload,
} from "lucide-react";
import { useMemo, useRef, useState, type ReactNode } from "react";

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const buttonClassName =
  "inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 px-3 text-xs font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50";
const primaryButtonClassName =
  "inline-flex h-8 items-center gap-1.5 rounded-md bg-foreground px-3 text-xs font-medium text-background outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50";
const inputClassName =
  "w-full rounded-md border border-border/80 bg-background/50 px-2.5 py-1.5 text-[13px] text-foreground outline-none placeholder:text-muted-foreground/70 focus:border-foreground/25";

type DriveFileRow = FunctionReturnType<typeof api.drive.files>[number];
type Mode =
  | { kind: "browse" }
  | { kind: "edit"; path: string; isNew: boolean }
  | { kind: "skill" }
  | { kind: "history" };

export function driveErrorMessage(error: unknown) {
  if (error instanceof ConvexError) {
    const data: unknown = error.data;
    if (data && typeof data === "object" && "message" in data && typeof data.message === "string") return data.message;
  }
  return error instanceof Error ? error.message : "Something went wrong.";
}

function folderEntries(files: DriveFileRow[], folder: string) {
  const prefix = folder ? `${folder}/` : "";
  const folders = new Map<string, { sizeBytes: number; count: number }>();
  const entries: DriveFileRow[] = [];
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    const rest = file.path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash === -1) {
      entries.push(file);
      continue;
    }
    const name = rest.slice(0, slash);
    const current = folders.get(name) ?? { sizeBytes: 0, count: 0 };
    folders.set(name, { sizeBytes: current.sizeBytes + file.sizeBytes, count: current.count + 1 });
  }
  return {
    folders: [...folders].sort(([left], [right]) => left.localeCompare(right)),
    files: entries.sort((left, right) => left.path.localeCompare(right.path)),
  };
}

export function SettingsDrive() {
  const overview = useQuery(api.drive.overview, {});
  const requestedDrive = useSearch({ strict: false, select: (search): unknown => Reflect.get(search, "drive") });
  const [chosenDrive, setDrive] = useState(() => typeof requestedDrive === "string" ? requestedDrive : "personal");
  const drive = !overview || overview.drives.some((item) => item.drive === chosenDrive) ? chosenDrive : "personal";
  const [folder, setFolder] = useState("");
  const [mode, setMode] = useState<Mode>({ kind: "browse" });
  const [error, setError] = useState<string>();
  const files = useQuery(api.drive.files, overview || chosenDrive === "personal" ? { drive } : "skip");
  const selected = overview?.drives.find((item) => item.drive === drive);
  const full = overview ? overview.usedBytes >= overview.quotaBytes : false;

  const selectDrive = (next: string) => {
    setDrive(next);
    setFolder("");
    setMode({ kind: "browse" });
    setError(undefined);
  };

  return (
    <div className="flex flex-col gap-5">
      <DriveUsage usedBytes={overview?.usedBytes} quotaBytes={overview?.quotaBytes} />
      {full ? <DriveFullNotice /> : null}

      <div className="flex flex-wrap items-center gap-2">
        <DriveScopeSelect drive={drive} drives={overview?.drives} label={selected?.label} onSelect={selectDrive} />
        <span className="min-w-0 flex-1" />
        <button type="button" className={buttonClassName} onClick={() => setMode({ kind: "skill" })}>
          <ScrollText className="size-3.5" aria-hidden="true" />
          New skill
        </button>
        <button
          type="button"
          className={buttonClassName}
          disabled={files === undefined}
          onClick={() => setMode({
            kind: "edit",
            path: DRIVE_INSTRUCTIONS_FILE,
            isNew: !files?.some((file) => file.path === DRIVE_INSTRUCTIONS_FILE),
          })}
        >
          <FileText className="size-3.5" aria-hidden="true" />
          Instructions
        </button>
        <button
          type="button"
          className={cn(buttonClassName, mode.kind === "history" && "bg-foreground/[0.08]")}
          onClick={() => setMode(mode.kind === "history" ? { kind: "browse" } : { kind: "history" })}
        >
          <History className="size-3.5" aria-hidden="true" />
          History
        </button>
      </div>

      {selected ? <p className="-mt-3 text-xs text-muted-foreground">{selected.description}</p> : null}

      {error ? (
        <div role="alert" className="rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      ) : null}

      <DriveModeView
        mode={mode}
        drive={drive}
        files={files}
        folder={folder}
        uploadLimitBytes={overview?.uploadLimitBytes}
        onModeChange={setMode}
        onFolderChange={setFolder}
        onError={setError}
      />
    </div>
  );
}

function DriveScopeSelect({
  drive,
  drives,
  label,
  onSelect,
}: {
  drive: string;
  drives: ReadonlyArray<{ drive: string; label: string }> | undefined;
  label: string | undefined;
  onSelect: (drive: string) => void;
}) {
  return (
    <Select value={drive} onValueChange={(value) => value && onSelect(value)}>
      <SelectTrigger size="sm" aria-label="Drive scope" className="h-8 min-w-52 max-w-full border-border/80 bg-transparent text-[13px] dark:bg-transparent">
        <SelectValue>{label ?? "Personal"}</SelectValue>
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false}>
        {(drives ?? [{ drive: "personal", label: "Personal", description: "" }]).map((item) => (
          <SelectItem key={item.drive} value={item.drive}>{item.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function DriveModeView({
  mode,
  drive,
  files,
  folder,
  uploadLimitBytes,
  onModeChange,
  onFolderChange,
  onError,
}: {
  mode: Mode;
  drive: string;
  files: DriveFileRow[] | undefined;
  folder: string;
  uploadLimitBytes: number | undefined;
  onModeChange: (mode: Mode) => void;
  onFolderChange: (folder: string) => void;
  onError: (error: string | undefined) => void;
}) {
  if (mode.kind === "edit") {
    return (
      <DriveEditor
        key={`${drive}:${mode.path}`}
        drive={drive}
        path={mode.path}
        isNew={mode.isNew}
        onDone={() => onModeChange({ kind: "browse" })}
      />
    );
  }
  if (mode.kind === "skill") {
    return (
      <NewSkillForm
        drive={drive}
        existing={files ?? []}
        onDone={(path) => onModeChange(path ? { kind: "edit", path, isNew: false } : { kind: "browse" })}
      />
    );
  }
  if (mode.kind === "history") return <DriveHistory drive={drive} onError={onError} />;
  return (
    <DriveBrowser
      drive={drive}
      files={files}
      folder={folder}
      uploadLimitBytes={uploadLimitBytes}
      onFolderChange={onFolderChange}
      onOpen={(path) => onModeChange({ kind: "edit", path, isNew: false })}
      onError={onError}
    />
  );
}

function DriveUsage({ usedBytes, quotaBytes }: { usedBytes?: number; quotaBytes?: number }) {
  const ratio = usedBytes !== undefined && quotaBytes ? Math.min(1, usedBytes / quotaBytes) : 0;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card/40 px-4 py-3">
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <span className="font-medium text-foreground">Storage</span>
        <span className="text-xs tabular-nums text-muted-foreground">
          {usedBytes === undefined || !quotaBytes ? "…" : `${formatDriveBytes(usedBytes)} of ${formatDriveBytes(quotaBytes)} used`}
        </span>
      </div>
      <div
        role="meter"
        aria-label="Drive storage used"
        aria-valuemin={0}
        aria-valuemax={quotaBytes ?? 0}
        aria-valuenow={usedBytes ?? 0}
        className="h-1.5 overflow-hidden rounded-full bg-foreground/[0.08]"
      >
        <div
          className={cn("h-full rounded-full", ratio >= 1 ? "bg-destructive" : ratio >= 0.9 ? "bg-[color:var(--cohere-coral)]" : "bg-foreground/60")}
          style={{ width: `${ratio * 100}%` }}
        />
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        Drive keeps instructions, skills, and files outside Git for every thread in a scope. Only current files count; history keeps earlier versions for 24 hours.
      </p>
    </div>
  );
}

export function DriveFullNotice({ action }: { action?: ReactNode }) {
  return (
    <div role="status" className="flex items-start gap-3 rounded-lg border border-destructive/25 bg-destructive/5 px-4 py-3 text-xs leading-5">
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-destructive">Drive is full</p>
        <p className="text-muted-foreground">
          Autopr can't save new Drive changes until you free space. Deleting files frees space immediately.
        </p>
      </div>
      {action}
    </div>
  );
}

function DriveBrowser({
  drive,
  files,
  folder,
  uploadLimitBytes,
  onFolderChange,
  onOpen,
  onError,
}: {
  drive: string;
  files: DriveFileRow[] | undefined;
  folder: string;
  uploadLimitBytes: number | undefined;
  onFolderChange: (folder: string) => void;
  onOpen: (path: string) => void;
  onError: (error: string | undefined) => void;
}) {
  const generateUploadUrl = useMutation(api.drive.generateUploadUrl);
  const commitUpload = useAction(api.drive.commitUpload);
  const downloadUrl = useAction(api.drive.downloadUrl);
  const remove = useMutation(api.drive.remove);
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState<string>();
  const entries = useMemo(() => folderEntries(files ?? [], folder), [files, folder]);
  const crumbs = folder ? folder.split("/") : [];
  const at = (name: string) => (folder ? `${folder}/${name}` : name);

  const upload = async (list: FileList | null) => {
    const selected = Array.from(list ?? []);
    if (selected.length === 0) return;
    onError(undefined);
    const total = selected.reduce((sum, file) => sum + file.size, 0);
    if (uploadLimitBytes && total > uploadLimitBytes) {
      onError(`Each upload supports up to ${formatDriveBytes(uploadLimitBytes)} total. Split bigger sets into several uploads.`);
      return;
    }
    setUploading(selected.length === 1 ? selected[0].name : `${selected.length} files`);
    try {
      const results = await Promise.allSettled(selected.map(async (file) => {
        const path = at(file.name);
        const { url, key } = await generateUploadUrl({ drive, path, sizeBytes: file.size });
        const response = await fetch(url, {
          method: "PUT",
          body: file,
          headers: { "Content-Type": file.type || "application/octet-stream" },
        });
        if (!response.ok) throw new Error(`Upload of ${file.name} failed (${response.status}).`);
        await commitUpload({ drive, path, key });
      }));
      const failure = results.find((result) => result.status === "rejected");
      if (failure) onError(driveErrorMessage(failure.reason));
    } finally {
      setUploading(undefined);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const download = async (path: string) => {
    try {
      window.open(await downloadUrl({ drive, path }), "_blank", "noopener");
    } catch (error) {
      onError(driveErrorMessage(error));
    }
  };

  const removePath = async (path: string, isFolder: boolean) => {
    if (!window.confirm(isFolder ? `Delete the folder ${path} and everything in it?` : `Delete ${path}?`)) return;
    try {
      onError(undefined);
      await remove({ drive, path, folder: isFolder });
    } catch (error) {
      onError(driveErrorMessage(error));
    }
  };

  return (
    <section aria-label="Drive files" className="flex flex-col gap-2.5">
      <div className="flex min-h-8 items-center gap-2">
        <nav aria-label="Folder" className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5 text-[13px]">
          <button type="button" className="rounded px-1 font-medium text-foreground hover:bg-foreground/[0.05]" onClick={() => onFolderChange("")}>
            Drive
          </button>
          {crumbs.map((crumb, index) => (
            <span key={crumbs.slice(0, index + 1).join("/")} className="flex items-center gap-0.5">
              <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <button
                type="button"
                className="rounded px-1 text-foreground/85 hover:bg-foreground/[0.05]"
                onClick={() => onFolderChange(crumbs.slice(0, index + 1).join("/"))}
              >
                {crumb}
              </button>
            </span>
          ))}
        </nav>
        <input ref={inputRef} type="file" multiple hidden aria-label="Upload files" onChange={(event) => void upload(event.target.files)} />
        <button type="button" className={buttonClassName} disabled={Boolean(uploading)} onClick={() => inputRef.current?.click()}>
          <Upload className="size-3.5" aria-hidden="true" />
          {uploading ? `Uploading ${uploading}…` : "Upload"}
        </button>
      </div>

      <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70 bg-card/40">
        {files === undefined ? (
          <p className="px-4 py-6 text-center text-xs text-muted-foreground">Loading…</p>
        ) : entries.folders.length === 0 && entries.files.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs leading-5 text-muted-foreground">
            {folder ? "This folder is empty." : "This drive is empty. Upload files, add instructions, or create a skill. You can also ask Autopr in a thread to save something to Drive."}
          </p>
        ) : null}
        {entries.folders.map(([name, summary]) => (
          <DriveRow
            key={`folder:${name}`}
            icon={<Folder className="size-4 text-muted-foreground" aria-hidden="true" />}
            label={name}
            detail={`${summary.count} ${summary.count === 1 ? "file" : "files"} · ${formatDriveBytes(summary.sizeBytes)}`}
            onOpen={() => onFolderChange(at(name))}
            menu={[{ label: "Delete folder", icon: Trash2, destructive: true, onSelect: () => void removePath(at(name), true) }]}
          />
        ))}
        {entries.files.map((file) => {
          const name = file.path.slice(folder ? folder.length + 1 : 0);
          return (
            <DriveRow
              key={file.path}
              icon={file.skillName ? <ScrollText className="size-4 text-muted-foreground" aria-hidden="true" /> : <FileText className="size-4 text-muted-foreground" aria-hidden="true" />}
              label={name}
              detail={[
                formatDriveBytes(file.sizeBytes),
                formatRelativeTime(file.updatedAt, { suffix: true }),
                file.skillName ? `skill ${file.skillName}` : undefined,
              ].filter(Boolean).join(" · ")}
              onOpen={() => onOpen(file.path)}
              menu={[
                { label: "Download", icon: Download, onSelect: () => void download(file.path) },
                { label: "Delete", icon: Trash2, destructive: true, onSelect: () => void removePath(file.path, false) },
              ]}
            />
          );
        })}
      </div>
    </section>
  );
}

function DriveRow({
  icon,
  label,
  detail,
  onOpen,
  menu,
}: {
  icon: ReactNode;
  label: string;
  detail: string;
  onOpen: () => void;
  menu: Array<{ label: string; icon: typeof Trash2; destructive?: boolean; onSelect: () => void }>;
}) {
  return (
    <div className="flex items-center gap-2 pr-2">
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-3 px-4 py-2.5 text-left outline-none hover:bg-foreground/[0.03] focus-visible:bg-foreground/[0.05]">
        {icon}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] text-foreground">{label}</span>
          <span className="block truncate text-[11.5px] text-muted-foreground">{detail}</span>
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              aria-label={`Actions for ${label}`}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            />
          }
        >
          <MoreHorizontal className="size-4" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={4} className="w-44 p-1">
          {menu.map((item) => {
            const Icon = item.icon;
            return (
              <DropdownMenuItem key={item.label} variant={item.destructive ? "destructive" : "default"} onClick={item.onSelect}>
                <Icon aria-hidden="true" />
                {item.label}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function DriveEditor({ drive, path, isNew, onDone }: { drive: string; path: string; isNew: boolean; onDone: () => void }) {
  const readText = useAction(api.drive.readText);
  const saveText = useAction(api.drive.saveText);
  const [state, setState] = useState<{ status: "loading" } | { status: "ready"; text: string } | { status: "error"; message: string }>(
    isNew ? { status: "ready", text: "" } : { status: "loading" },
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [requested, setRequested] = useState(isNew);
  if (!requested) {
    setRequested(true);
    readText({ drive, path })
      .then(({ text }) => setState({ status: "ready", text }))
      .catch((error: unknown) => setState({ status: "error", message: driveErrorMessage(error) }));
  }

  const save = async () => {
    if (state.status !== "ready") return;
    setSaving(true);
    setSaveError(undefined);
    try {
      await saveText({ drive, path, content: state.text });
      onDone();
    } catch (error) {
      setSaveError(driveErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label={`Edit ${path}`} className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-foreground">{path}</p>
        <button type="button" className={buttonClassName} onClick={onDone}>Cancel</button>
        <button type="button" className={primaryButtonClassName} disabled={state.status !== "ready" || saving} onClick={() => void save()}>
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
      {path === DRIVE_INSTRUCTIONS_FILE ? (
        <p className="text-xs leading-5 text-muted-foreground">
          Instructions in this drive's root AGENTS.md apply to every thread in its scope.
        </p>
      ) : null}
      {saveError ? <p role="alert" className="text-xs text-destructive">{saveError}</p> : null}
      {state.status === "loading" ? (
        <p className="rounded-lg border border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">Loading…</p>
      ) : state.status === "error" ? (
        <p className="rounded-lg border border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">{state.message}</p>
      ) : (
        <textarea
          aria-label={`Contents of ${path}`}
          value={state.text}
          onChange={(event) => setState({ status: "ready", text: event.target.value })}
          spellCheck={false}
          className="min-h-80 w-full resize-y rounded-lg border border-border/70 bg-card/40 p-3 font-mono text-[12.5px] leading-relaxed text-foreground outline-none focus:border-foreground/25"
        />
      )}
    </section>
  );
}

function NewSkillForm({ drive, existing, onDone }: { drive: string; existing: DriveFileRow[]; onDone: (path?: string) => void }) {
  const saveText = useAction(api.drive.saveText);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const path = `skills/${name}/SKILL.md`;
  const nameError = name && !SKILL_NAME.test(name)
    ? "Use lowercase letters, digits, and hyphens."
    : existing.some((file) => file.path === path) ? "A skill with this name already exists in this drive." : undefined;

  const create = async () => {
    setSaving(true);
    setError(undefined);
    try {
      await saveText({ drive, path, content: formatSkillFile({ name, description, instructions }) });
      onDone();
    } catch (cause) {
      setError(driveErrorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label="New skill" className="flex flex-col gap-3 rounded-lg border border-border/70 bg-card/40 p-4">
      <div>
        <h3 className="text-[13px] font-medium text-foreground">New skill</h3>
        <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
          Saved at skills/&lt;name&gt;/SKILL.md. Autopr sees the name and description in every thread in this scope and reads the instructions when needed. Invoke it with $name.
        </p>
      </div>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        Name
        <input value={name} onChange={(event) => setName(event.target.value.trim())} placeholder="deploy" maxLength={64} className={inputClassName} />
        {nameError ? <span className="text-destructive">{nameError}</span> : null}
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        Description
        <input
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="Use when asked to deploy. Deploys the application to staging or production."
          maxLength={1024}
          className={inputClassName}
        />
        <span>Optional, but start with when to use the skill: without it Autopr cannot tell when the skill applies.</span>
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        Instructions
        <textarea
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          placeholder={"1. Run `scripts/deploy.sh <environment>`\n2. Verify the deployment at the environment URL"}
          className={cn(inputClassName, "min-h-40 resize-y font-mono text-[12.5px] leading-relaxed")}
        />
      </label>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <div className="flex justify-end gap-2">
        <button type="button" className={buttonClassName} onClick={() => onDone()}>Cancel</button>
        <button
          type="button"
          className={primaryButtonClassName}
          disabled={!name || Boolean(nameError) || !instructions.trim() || saving}
          onClick={() => void create()}
        >
          {saving ? "Creating…" : "Create skill"}
        </button>
      </div>
    </section>
  );
}

const ACTION_LABELS = {
  created: "Created",
  updated: "Updated",
  deleted: "Deleted",
  restored: "Restored",
  replaced: "Previous version replaced",
} as const;

function DriveHistory({ drive, onError }: { drive: string; onError: (error: string | undefined) => void }) {
  const versions = useQuery(api.drive.history, { drive });
  const restore = useMutation(api.drive.restore);
  const [restoring, setRestoring] = useState<Id<"driveVersions">>();

  const restoreVersion = async (versionId: Id<"driveVersions">) => {
    setRestoring(versionId);
    onError(undefined);
    try {
      await restore({ versionId });
    } catch (error) {
      onError(driveErrorMessage(error));
    } finally {
      setRestoring(undefined);
    }
  };

  return (
    <section aria-label="Drive history" className="flex flex-col gap-2.5">
      <p className="text-xs leading-5 text-muted-foreground">
        Saved versions from the last 24 hours and the threads that made them. Restore brings back an earlier version as a new version, so nothing is lost.
      </p>
      <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70 bg-card/40">
        {versions === undefined ? (
          <p className="px-4 py-6 text-center text-xs text-muted-foreground">Loading…</p>
        ) : versions.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-muted-foreground">No changes in the last 24 hours.</p>
        ) : versions.map((version) => (
          <div key={version.versionId} className="flex items-center gap-3 px-4 py-2.5">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-mono text-[12.5px] text-foreground">{version.path}</span>
              <span className="block truncate text-[11.5px] text-muted-foreground">
                {ACTION_LABELS[version.action]} {formatRelativeTime(version.createdAt, { suffix: true })} · {formatDriveBytes(version.sizeBytes)}
                {version.thread ? (
                  <>
                    {" · "}
                    <Link
                      to="/project/$projectId/thread/$threadId"
                      params={{ projectId: version.thread.projectId, threadId: version.thread.threadId }}
                      className="underline-offset-2 hover:text-foreground hover:underline"
                    >
                      {version.thread.title}
                    </Link>
                  </>
                ) : version.action === "deleted" ? null : " · from the Drive page"}
              </span>
            </span>
            <button
              type="button"
              className={buttonClassName}
              disabled={restoring !== undefined}
              onClick={() => void restoreVersion(version.versionId)}
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              {restoring === version.versionId ? "Restoring…" : "Restore"}
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}

