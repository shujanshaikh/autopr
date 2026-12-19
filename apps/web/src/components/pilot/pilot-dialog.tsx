import { api } from "@autopr/backend/convex/_generated/api";
import { selectAgentModel, selectAgentReasoningEffort } from "@autopr/backend/convex/lib/agentModels";
import { type ProjectSettings, type ReasoningEffort, storedModelSelection } from "@autopr/backend/convex/lib/projectSettings";
import { PILOT_FACES, type PilotFace as Face, DEFAULT_PILOT_FACE, MAX_PILOT_NAME_LENGTH } from "@autopr/shared/pilot";
import { Button } from "@autopr/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@autopr/ui/components/dialog";
import { X } from "@autopr/ui/components/icons";
import { Input } from "@autopr/ui/components/input";
import { Label } from "@autopr/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@autopr/ui/components/select";
import { cn } from "@autopr/ui/lib/utils";
import { useMutation } from "convex/react";
import { type FormEvent, useRef, useState } from "react";

import { AgentModelPicker } from "#/components/agent-model-picker";
import { PILOT_FACE_ART, PilotFace, PilotMascot } from "#/components/pilot/pilot-face";
import { useModelProviders } from "#/lib/model-providers";

export type PilotDialogTarget =
  | { kind: "create"; projectId: string | undefined }
  | { kind: "promote"; threadId: string; projectId: string; title: string };

function initialPilotName(target: PilotDialogTarget | null) {
  return target?.kind === "promote" ? target.title.slice(0, MAX_PILOT_NAME_LENGTH) : "";
}

export function PilotDialog({
  target: requestedTarget,
  projects,
  onClose,
  onDone,
}: {
  target: PilotDialogTarget | null;
  projects: ReadonlyArray<{ projectId: string; repoFullName: string; agentSettings?: ProjectSettings }>;
  onClose: () => void;
  onDone: (pilot: { projectId: string; threadId: string }) => void;
}) {
  const createPilot = useMutation(api.pilots.create);
  const promoteThread = useMutation(api.pilots.promote);
  const [target, setTarget] = useState(requestedTarget);
  const [name, setName] = useState(() => initialPilotName(requestedTarget));
  const [face, setFace] = useState<Face>(DEFAULT_PILOT_FACE);
  const [projectId, setProjectId] = useState(requestedTarget?.projectId);
  const [modelChoice, setModelChoice] = useState<string>();
  const [reasoningChoice, setReasoningChoice] = useState<ReasoningEffort>();
  const { modelOptions } = useModelProviders(requestedTarget?.kind === "create");
  const popupRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (requestedTarget && requestedTarget !== target) {
    setTarget(requestedTarget);
    setName(initialPilotName(requestedTarget));
    setFace(DEFAULT_PILOT_FACE);
    setProjectId(requestedTarget.projectId);
    setModelChoice(undefined);
    setReasoningChoice(undefined);
    setError(null);
  }

  const selectedProjectId = projects.some((project) => project.projectId === projectId)
    ? projectId
    : projects[0]?.projectId;
  const projectModel = storedModelSelection(projects.find((project) => project.projectId === selectedProjectId)?.agentSettings?.model);
  const selectedModel = selectAgentModel(modelOptions, modelOptions.find((option) => option.key === modelChoice) ?? projectModel);
  const reasoningEffort = selectAgentReasoningEffort(selectedModel, reasoningChoice ?? projectModel?.reasoningEffort);
  const trimmedName = name.trim();
  const canSubmit = Boolean(trimmedName) && !saving && (target?.kind === "promote" || Boolean(selectedProjectId));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!target || !canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      if (target.kind === "promote") {
        await promoteThread({ threadId: target.threadId, name: trimmedName, face });
        onDone({ projectId: target.projectId, threadId: target.threadId });
      } else if (selectedProjectId) {
        const threadId = await createPilot({
          projectId: selectedProjectId,
          name: trimmedName,
          face,
          agentProvider: selectedModel?.provider,
          agentModel: selectedModel?.modelId,
          agentReasoningEffort: reasoningEffort,
        });
        onDone({ projectId: selectedProjectId, threadId });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the Pilot.");
    } finally {
      setSaving(false);
    }
  };

  const art = PILOT_FACE_ART[face];
  const repoName = projects.find((project) => project.projectId === (target?.kind === "promote" ? target.projectId : selectedProjectId))
    ?.repoFullName.split("/").at(-1);

  return (
    <Dialog open={Boolean(requestedTarget)} onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        ref={popupRef}
        initialFocus={() => window.matchMedia("(pointer: coarse)").matches ? popupRef.current : nameRef.current}
        className="flex max-h-[calc(100dvh-1.5rem)] max-w-[calc(100%-1.5rem)] flex-col gap-0 overflow-hidden p-0 sm:max-h-[calc(100dvh-2rem)] sm:max-w-[min(640px,calc(100%-2rem))]"
      >
        <form className="flex min-h-0 flex-col sm:flex-row" onSubmit={(event) => void submit(event)}>
          <div
            style={{ background: `linear-gradient(170deg, ${art.tile}, color-mix(in oklab, ${art.tile} 82%, ${art.body[1]}))` }}
            className={cn(
              "flex shrink-0 items-center gap-3 py-2 pl-5 pr-14 transition-[background] duration-300 sm:w-[230px] sm:flex-col sm:gap-6 sm:px-4 sm:pb-6 sm:pt-10 sm:text-center",
              art.lightTile ? "text-[#1b1b22]" : "text-white",
            )}
          >
            <div className="flex min-h-0 items-center sm:flex-1">
              <PilotMascot face={face} className="aspect-[7/9] max-h-full w-11 sm:w-[190px]" />
            </div>
            <div className="min-w-0 flex-1 sm:w-full sm:flex-none">
              <p className={cn("truncate text-[16px] sm:text-[19px] font-semibold tracking-[-0.01em]", !trimmedName && "opacity-45")}>
                {trimmedName || "Mobile"}
              </p>
              <p className="truncate text-[12.5px] opacity-70">{repoName ? `Pilot of ${repoName}` : "Pilot"}</p>
            </div>
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <DialogHeader className="px-5 pb-0 pt-4 sm:pt-5">
              <DialogTitle className="text-[15px]">{target?.kind === "promote" ? "Promote to Pilot" : "New Pilot"}</DialogTitle>
              <DialogDescription className="sr-only">
                A Pilot runs a crew of threads for one area or feature and tells you only what needs you.
              </DialogDescription>
            </DialogHeader>

            <div className="minimal-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-5 pb-3.5 pt-2.5 sm:space-y-4 sm:pb-5 sm:pt-4">
              <div className="space-y-1.5">
                <Label htmlFor="pilot-name" className="text-[12px] text-muted-foreground">Name</Label>
                <Input
                  id="pilot-name"
                  ref={nameRef}
                  className="max-sm:h-10"
                  value={name}
                  maxLength={MAX_PILOT_NAME_LENGTH}
                  placeholder="Mobile"
                  onChange={(event) => setName(event.target.value)}
                />
              </div>

              {target?.kind === "create" ? (
                <>
                  <div className="space-y-1.5">
                    <Label className="text-[12px] text-muted-foreground">Project</Label>
                    <Select value={selectedProjectId ?? ""} onValueChange={(value) => setProjectId(value ?? undefined)}>
                      <SelectTrigger className="w-full max-sm:data-[size=default]:h-10">
                        <SelectValue placeholder="Choose a project">
                          {projects.find((project) => project.projectId === selectedProjectId)?.repoFullName}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {projects.map((project) => (
                          <SelectItem key={project.projectId} value={project.projectId}>{project.repoFullName}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className="text-[12px] leading-relaxed text-muted-foreground">
                      The Pilot takes crew threads only from this project.
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-[12px] text-muted-foreground">Model</Label>
                    <AgentModelPicker
                      models={modelOptions}
                      value={selectedModel?.key ?? ""}
                      onValueChange={setModelChoice}
                      disabled={modelOptions.length === 0}
                      side="bottom"
                      triggerClassName="h-9 max-sm:h-10 w-full max-w-none rounded-[var(--radius-md)] border border-border bg-background pl-3 pr-2 text-sm font-normal [&>svg:last-child]:ml-auto"
                      reasoning={{ efforts: selectedModel?.reasoningEfforts ?? [], value: reasoningEffort, onValueChange: setReasoningChoice }}
                    />
                    <p className="text-[12px] leading-relaxed text-muted-foreground">
                      Change it any time from the Pilot's composer.
                    </p>
                  </div>
                </>
              ) : null}

              <fieldset className="space-y-1.5">
                <legend className="mb-1.5 text-[12px] text-muted-foreground">Face</legend>
                <div className="grid grid-cols-4 gap-2.5">
                  {PILOT_FACES.map((option) => (
                    <button
                      key={option}
                      type="button"
                      aria-label={PILOT_FACE_ART[option].label}
                      title={PILOT_FACE_ART[option].label}
                      aria-pressed={face === option}
                      onClick={() => setFace(option)}
                      className={cn(
                        "flex aspect-square rounded-[12px] outline-none transition-transform hover:-translate-y-px focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover motion-reduce:transition-none motion-reduce:hover:translate-y-0",
                        face === option && "ring-2 ring-foreground ring-offset-2 ring-offset-popover",
                      )}
                    >
                      <PilotFace face={option} className="size-full rounded-[12px]" />
                    </button>
                  ))}
                </div>
              </fieldset>

              {target?.kind === "promote" ? (
                <p className="text-[12px] leading-relaxed text-muted-foreground">
                  The thread keeps its history, machine, and pull request, and takes the Pilot's name.
                </p>
              ) : null}

              {error ? <p className="text-[12px] text-destructive" role="alert">{error}</p> : null}
            </div>

            <DialogFooter className="flex-row justify-end gap-2 border-t border-border px-5 py-3 max-sm:*:h-10 max-sm:*:flex-1 max-sm:*:text-sm">
              <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onClose}>Cancel</Button>
              <Button type="submit" size="sm" disabled={!canSubmit}>
                {target?.kind === "promote" ? (saving ? "Promoting…" : "Promote") : saving ? "Creating…" : "Create Pilot"}
              </Button>
            </DialogFooter>
          </div>
        </form>
        <DialogClose
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn(
                "absolute right-2 top-2 max-sm:right-3 max-sm:top-[18px] max-sm:size-9",
                art.lightTile
                  ? "max-sm:text-[#1b1b22] max-sm:hover:bg-black/10 max-sm:hover:text-[#1b1b22]"
                  : "max-sm:text-white max-sm:hover:bg-white/15 max-sm:hover:text-white",
              )}
            />
          }
        >
          <X />
          <span className="sr-only">Close</span>
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}
