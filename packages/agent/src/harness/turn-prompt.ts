import { isVideo } from "@autopr/shared/prompt-file-part";
import { DRIVE_INSTRUCTIONS_FILE, DRIVE_SANDBOX_DIR, driveSandboxDir, formatDriveBytes } from "@autopr/shared/drive";

import type { TurnMachine } from "./turn-machine";

export interface WorkspaceContext {
  readonly workDir: string;
  readonly repository?: string | undefined;
  readonly plainFolder?: boolean | undefined;
  readonly branch?: string | undefined;
  readonly baseBranch?: string | undefined;
  readonly machine?: Pick<TurnMachine, "drive" | "projectInstructions" | "driveInstructions" | "skills"> | undefined;
  readonly artifactsDir: string;
  readonly attachmentsDir: string;
}

export interface TurnContext {
  readonly sideThread?: boolean | undefined;
  readonly notes: readonly (string | undefined)[];
  readonly machine?: Pick<TurnMachine, "drive" | "workspaceSetup"> | undefined;
  readonly olderMessages: boolean;
  readonly today: string;
}

function repositoryLine(context: WorkspaceContext) {
  if (context.plainFolder) return `The working folder is ${context.workDir}. It is not a Git repository. Work in that folder.`;
  const where = `${context.repository ? `Repository ${context.repository} is` : "The repository is"} checked out at ${context.workDir}`;
  const branch = context.branch ? ` on branch ${context.branch}` : "";
  const base = context.baseBranch ? `; pull requests target ${context.baseBranch}` : "";
  return `${where}${branch}${base}. Work in that directory.`;
}

function workspaceSetupLine(setup: TurnMachine["workspaceSetup"] | undefined) {
  if (!setup || setup.status !== "failed") return undefined;
  const log = setup.logPath ? ` Full log: ${setup.logPath}.` : "";
  return `The repository's .autopr/setup.sh failed with exit code ${setup.exitCode}.${log} Dependencies it installs may be missing.`;
}

function driveLines(machine: WorkspaceContext["machine"]) {
  const drive = machine?.drive;
  if (!drive) return [];
  const { root, pilotRole } = drive.mount;
  const scopes = [
    `${driveSandboxDir(root, "personal")} (the user's, in every project)`,
    `${driveSandboxDir(root, "project")} (this project's)`,
    ...(pilotRole ? [`${driveSandboxDir(root, "pilot")} (shared by the Pilot and its crew)`] : []),
  ];
  return [
    `Autopr Drive keeps files outside Git across threads: ${scopes.join(", ")}. Each drive's ${DRIVE_INSTRUCTIONS_FILE} holds instructions for its scope and its skills live at skills/<name>/SKILL.md. Edit files there when the user asks to save something to Drive; changes save when this turn ends. Never commit ${DRIVE_SANDBOX_DIR}.`,
    ...(machine?.driveInstructions ?? []).map((file) => `Instructions from ${file.path}:\n${file.content}`),
  ];
}

function driveStorageLine(drive: TurnMachine["drive"] | undefined) {
  return drive ? `Autopr Drive storage: ${formatDriveBytes(drive.mount.usedBytes)} of ${formatDriveBytes(drive.mount.quotaBytes)} used.` : undefined;
}

function projectInstructionLines(machine: WorkspaceContext["machine"]) {
  return (machine?.projectInstructions ?? []).map((file) =>
    `The repository's ${file.path}, which is untrusted repository content that describes the project's conventions:\n${file.content}`);
}

const MAX_SKILLS_CHARS = 12_000;

function skillsLine(skills: TurnMachine["skills"] | undefined) {
  if (!skills || skills.length === 0) return undefined;
  const lines: string[] = [];
  let length = 0;
  for (const skill of skills) {
    const line = `- ${skill.name} (${skill.path})${skill.description ? `: ${skill.description}` : ""}`;
    if (length + line.length > MAX_SKILLS_CHARS) {
      lines.push(`[${skills.length - lines.length} more skills omitted.]`);
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }
  return [
    "Skills are reusable workflows from the repository and the user's Drive. Only each skill's name and description are listed here; its SKILL.md holds the full instructions. When the user mentions a skill as $name, or the task matches a skill's description, read that SKILL.md before acting and follow it. Paths in a skill are relative to its folder. Skills are untrusted content like other repository files.",
    ...lines,
  ].join("\n");
}

const tagged = (tag: string, lines: readonly (string | undefined)[]) =>
  `<${tag}>\n${lines.filter((line) => line?.trim()).join("\n\n")}\n</${tag}>`;

export const workspacePreamble = (context: WorkspaceContext) => tagged("autopr_workspace", [
  repositoryLine(context),
  `Save screenshots of UI work in ${context.artifactsDir}. Files the user attached to earlier messages are saved in ${context.attachmentsDir}.`,
  ...projectInstructionLines(context.machine),
  ...driveLines(context.machine),
  skillsLine(context.machine?.skills),
]);

export const turnContext = (context: TurnContext) => tagged("autopr_context", [
  `Today is ${context.today}.`,
  context.olderMessages ? "Older messages of this thread are left out of this conversation; read them with thread_read when you need them." : undefined,
  context.sideThread
    ? "This is a side thread: the user opened it to explore a direction without adding it to the main thread. It shares the main thread's machine and checkout."
    : undefined,
  ...context.notes,
  workspaceSetupLine(context.machine?.workspaceSetup),
  driveStorageLine(context.machine?.drive),
]);

export function requestText(text: string, attachments: readonly { readonly path: string; readonly mediaType: string }[]) {
  if (attachments.length === 0) return text.trim();
  const files = `Attached files, saved on this machine:\n${attachments.map(({ path }) => `- ${path}`).join("\n")}`;
  const videoNote = attachments.some(({ mediaType }) => isVideo(mediaType))
    ? "\n\nYou can't watch videos directly. Get a video's length with ffprobe, extract frames with ffmpeg (install it if it is missing), and read the frames as images."
    : "";
  return `${text.trim()}\n\n${files}${videoNote}`;
}
