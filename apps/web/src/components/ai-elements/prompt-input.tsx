import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@autopr/ui/components/input-group";
import { Spinner } from "@autopr/ui/components/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@autopr/ui/components/tooltip";
import { cn } from "@autopr/ui/lib/utils";
import type { ChatStatus, FileUIPart } from "ai";
import { ArrowUpIcon, SquareIcon, XIcon } from "lucide-react";
import { nanoid } from "nanoid";
import type {
  ChangeEvent,
  ChangeEventHandler,
  ClipboardEventHandler,
  ComponentProps,
  FormEvent,
  FormEventHandler,
  HTMLAttributes,
  KeyboardEventHandler,
  PropsWithChildren,
  ReactNode,
} from "react";
import {
  Children,
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

const convertBlobUrlToDataUrl = async (url: string): Promise<string | null> => {
  try {
    const response = await fetch(url);
    const blob = await response.blob();
    // oxlint-disable-next-line eslint-plugin-promise(avoid-new)
    return new Promise((resolve) => {
      const reader = new FileReader();
      // oxlint-disable-next-line eslint-plugin-unicorn(prefer-add-event-listener)
      reader.onloadend = () => resolve(reader.result as string);
      // oxlint-disable-next-line eslint-plugin-unicorn(prefer-add-event-listener)
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
};

const revokeObjectUrl = (url: string | undefined) => {
  if (url?.startsWith("blob:")) {
    URL.revokeObjectURL(url);
  }
};

export interface AttachmentsContext {
  files: (FileUIPart & { id: string })[];
  add: (files: File[] | FileList) => void;
  update: (id: string, patch: Partial<FileUIPart>) => void;
  remove: (id: string) => void;
  clear: () => void;
  openFileDialog: () => void;
}

interface PromptInputControllerProps {
  textInput: {
    value: string;
    setInput: (v: string) => void;
    clear: () => void;
  };
  attachments: AttachmentsContext;
  registerFileDialog: (open: () => void) => void;
}

const PromptInputController = createContext<PromptInputControllerProps | null>(null);

function usePromptInputController() {
  const ctx = use(PromptInputController);
  if (!ctx) {
    throw new Error("Wrap your component inside <PromptInputProvider>.");
  }
  return ctx;
}

/** Holds the prompt text and attachments so controls outside `PromptInput` can read them. */
export const PromptInputProvider = ({ children }: PropsWithChildren) => {
  const [textInput, setTextInput] = useState("");
  const clearInput = useCallback(() => setTextInput(""), []);
  const [attachmentFiles, setAttachmentFiles] = useState<(FileUIPart & { id: string })[]>([]);
  // oxlint-disable-next-line eslint(no-empty-function)
  const openRef = useRef<() => void>(() => {});

  const add = useCallback((files: File[] | FileList) => {
    const incoming = [...files];
    if (incoming.length === 0) {
      return;
    }

    setAttachmentFiles((prev) => [
      ...prev,
      ...incoming.map((file) => ({
        filename: file.name,
        id: nanoid(),
        mediaType: file.type,
        type: "file" as const,
        url: URL.createObjectURL(file),
      })),
    ]);
  }, []);

  const remove = useCallback((id: string) => {
    setAttachmentFiles((prev) => {
      const found = prev.find((f) => f.id === id);
      revokeObjectUrl(found?.url);
      return prev.filter((f) => f.id !== id);
    });
  }, []);

  const update = useCallback((id: string, patch: Partial<FileUIPart>) => {
    setAttachmentFiles((prev) =>
      prev.map((file) => {
        if (file.id !== id) {
          return file;
        }

        if (patch.url && patch.url !== file.url) {
          revokeObjectUrl(file.url);
        }

        return { ...file, ...patch, id };
      })
    );
  }, []);

  const clear = useCallback(() => {
    setAttachmentFiles((prev) => {
      for (const f of prev) {
        revokeObjectUrl(f.url);
      }
      return [];
    });
  }, []);

  const attachmentsRef = useRef(attachmentFiles);

  useEffect(() => {
    attachmentsRef.current = attachmentFiles;
  }, [attachmentFiles]);

  useEffect(
    () => () => {
      for (const f of attachmentsRef.current) {
        revokeObjectUrl(f.url);
      }
    },
    []
  );

  const openFileDialog = useCallback(() => {
    openRef.current?.();
  }, []);

  const attachments = useMemo<AttachmentsContext>(
    () => ({
      add,
      clear,
      files: attachmentFiles,
      openFileDialog,
      remove,
      update,
    }),
    [attachmentFiles, add, remove, update, clear, openFileDialog]
  );

  const registerFileDialog = useCallback((open: () => void) => {
    openRef.current = open;
  }, []);

  const controller = useMemo<PromptInputControllerProps>(
    () => ({
      registerFileDialog,
      attachments,
      textInput: {
        clear: clearInput,
        setInput: setTextInput,
        value: textInput,
      },
    }),
    [textInput, clearInput, attachments, registerFileDialog]
  );

  return (
    <PromptInputController.Provider value={controller}>
      {children}
    </PromptInputController.Provider>
  );
};

// Inside a PromptInput, `add` only accepts files matching its `accept`.
const LocalAttachmentsContext = createContext<AttachmentsContext | null>(null);

export const usePromptInputAttachments = () => {
  const local = use(LocalAttachmentsContext);
  const controller = use(PromptInputController);
  const context = local ?? controller?.attachments;
  if (!context) {
    throw new Error("usePromptInputAttachments must be used within a PromptInput or PromptInputProvider");
  }
  return context;
};

export interface PromptInputMessage {
  text: string;
  files: (FileUIPart & { id?: string })[];
}

export type PromptInputProps = Omit<
  HTMLAttributes<HTMLFormElement>,
  "onSubmit" | "onError"
> & {
  accept?: string;
  multiple?: boolean;
  onSubmit: (
    message: PromptInputMessage,
    event: FormEvent<HTMLFormElement>
  ) => void | Promise<void>;
  clearOnSubmit?: "success" | "submit";
};

export const PromptInput = ({
  className,
  accept,
  multiple,
  onSubmit,
  clearOnSubmit = "success",
  children,
  ...props
}: PromptInputProps) => {
  const controller = usePromptInputController();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const files = controller.attachments.files;

  const matchesAccept = useCallback(
    (f: File) => {
      if (!accept || accept.trim() === "") {
        return true;
      }

      const patterns = accept
        .split(",")
        .flatMap((s) => {
          const trimmed = s.trim();
          return trimmed ? [trimmed] : [];
        });

      return patterns.some((pattern) => {
        if (pattern.endsWith("/*")) {
          const prefix = pattern.slice(0, -1);
          return f.type.startsWith(prefix);
        }
        return f.type === pattern;
      });
    },
    [accept]
  );

  const { add: addToProvider, clear: clearAttachments } = controller.attachments;
  const add = useCallback(
    (fileList: File[] | FileList) => {
      const accepted = [...fileList].filter((f) => matchesAccept(f));
      if (accepted.length > 0) {
        addToProvider(accepted);
      }
    },
    [addToProvider, matchesAccept]
  );

  const { registerFileDialog } = controller;
  useEffect(() => {
    registerFileDialog(() => inputRef.current?.click());
  }, [registerFileDialog]);

  useEffect(() => {
    const form = formRef.current;
    if (!form) {
      return;
    }

    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
      }
    };
    const onDrop = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
      }
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        add(e.dataTransfer.files);
      }
    };
    form.addEventListener("dragover", onDragOver);
    form.addEventListener("drop", onDrop);
    return () => {
      form.removeEventListener("dragover", onDragOver);
      form.removeEventListener("drop", onDrop);
    };
  }, [add]);

  const updateSelectedFiles: ChangeEventHandler<HTMLInputElement> = useCallback(
    (event) => {
      if (event.currentTarget.files) {
        add(event.currentTarget.files);
      }
      // Reset so the same file can be picked again after it was removed.
      event.currentTarget.value = "";
    },
    [add]
  );

  const attachmentsCtx = useMemo<AttachmentsContext>(
    () => ({ ...controller.attachments, add }),
    [controller.attachments, add]
  );

  const handleSubmit: FormEventHandler<HTMLFormElement> = useCallback(
    async (event) => {
      event.preventDefault();

      const text = controller.textInput.value;
      const clearInputs = () => {
        clearAttachments();
        controller.textInput.clear();
      };

      try {
        const convertedFiles: PromptInputMessage["files"] = await Promise.all(
          files.map(async (item) => {
            if (item.url?.startsWith("blob:")) {
              const dataUrl = await convertBlobUrlToDataUrl(item.url);
              return { ...item, url: dataUrl ?? item.url };
            }
            return item;
          })
        );

        const result = onSubmit({ files: convertedFiles, text }, event);
        const clearsImmediately = clearOnSubmit === "submit";

        if (clearsImmediately) {
          clearInputs();
        }

        await result;
        if (!clearsImmediately) {
          clearInputs();
        }
      } catch {
        // Keep the inputs so the user can retry.
      }
    },
    [controller, files, onSubmit, clearAttachments, clearOnSubmit]
  );

  return (
    <LocalAttachmentsContext.Provider value={attachmentsCtx}>
      <input
        accept={accept}
        aria-label="Upload files"
        className="hidden"
        multiple={multiple}
        onChange={updateSelectedFiles}
        ref={inputRef}
        title="Upload files"
        type="file"
      />
      <form
        className="w-full"
        onSubmit={handleSubmit}
        ref={formRef}
        {...props}
      >
        <InputGroup
          className={cn(
            "h-auto overflow-hidden rounded-[var(--radius-xxl)] border-border/55 bg-muted/35 shadow-none transition-[border-color,background-color,box-shadow] duration-200",
            "has-[[data-slot=input-group-control]:focus-visible]:border-border/80 has-[[data-slot=input-group-control]:focus-visible]:bg-muted/45 has-[[data-slot=input-group-control]:focus-visible]:ring-0",
            "dark:bg-muted/20 dark:has-[[data-slot=input-group-control]:focus-visible]:bg-muted/30",
            className,
          )}
        >
          {children}
        </InputGroup>
      </form>
    </LocalAttachmentsContext.Provider>
  );
};

export type PromptInputBodyProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputBody = ({
  className,
  ...props
}: PromptInputBodyProps) => (
  <div className={cn("contents", className)} {...props} />
);

export type PromptInputTextareaProps = ComponentProps<
  typeof InputGroupTextarea
>;

export const PromptInputTextarea = ({
  onChange,
  onKeyDown,
  className,
  placeholder = "What would you like to know?",
  ...props
}: PromptInputTextareaProps) => {
  const controller = usePromptInputController();
  const attachments = usePromptInputAttachments();
  const isComposingRef = useRef(false);

  const handleKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = useCallback(
    (e) => {
      onKeyDown?.(e);

      if (e.defaultPrevented) {
        return;
      }

      if (e.key === "Enter") {
        if (isComposingRef.current || e.nativeEvent.isComposing) {
          return;
        }
        if (e.shiftKey) {
          return;
        }
        e.preventDefault();

        const { form } = e.currentTarget;
        const submitButton = form?.querySelector(
          'button[type="submit"]'
        ) as HTMLButtonElement | null;
        if (submitButton?.disabled) {
          return;
        }

        form?.requestSubmit();
      }

      if (
        e.key === "Backspace" &&
        e.currentTarget.value === "" &&
        attachments.files.length > 0
      ) {
        e.preventDefault();
        const lastAttachment = attachments.files.at(-1);
        if (lastAttachment) {
          attachments.remove(lastAttachment.id);
        }
      }
    },
    [onKeyDown, attachments]
  );

  const handlePaste: ClipboardEventHandler<HTMLTextAreaElement> = useCallback(
    (event) => {
      const items = event.clipboardData?.items;

      if (!items) {
        return;
      }

      const files: File[] = [];

      for (const item of items) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) {
            files.push(file);
          }
        }
      }

      if (files.length > 0) {
        event.preventDefault();
        attachments.add(files);
      }
    },
    [attachments]
  );

  const handleCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
  }, []);
  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const controlledProps = {
    onChange: (e: ChangeEvent<HTMLTextAreaElement>) => {
      controller.textInput.setInput(e.currentTarget.value);
      onChange?.(e);
    },
    value: controller.textInput.value,
  };

  return (
    <InputGroupTextarea
      className={cn(
        "field-sizing-content max-h-48 min-h-12 px-3.5 py-2.5 text-sm leading-relaxed placeholder:text-muted-foreground/50",
        className,
      )}
      name="message"
      onCompositionEnd={handleCompositionEnd}
      onCompositionStart={handleCompositionStart}
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
      placeholder={placeholder}
      {...props}
      {...controlledProps}
    />
  );
};

export type PromptInputHeaderProps = Omit<
  ComponentProps<typeof InputGroupAddon>,
  "align"
>;

export const PromptInputHeader = ({
  className,
  ...props
}: PromptInputHeaderProps) => (
  <InputGroupAddon
    align="block-end"
    className={cn(
      "order-first flex-wrap gap-1.5 px-3 pt-3 pb-0 empty:hidden",
      className,
    )}
    {...props}
  />
);

export type PromptInputFooterProps = Omit<
  ComponentProps<typeof InputGroupAddon>,
  "align"
>;

export const PromptInputFooter = ({
  className,
  ...props
}: PromptInputFooterProps) => (
  <InputGroupAddon
    align="block-end"
    className={cn("items-center justify-between gap-1.5 px-2 pb-2 pt-0.5", className)}
    {...props}
  />
);

export type PromptInputToolsProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputTools = ({
  className,
  ...props
}: PromptInputToolsProps) => (
  <div
    className={cn("flex min-w-0 items-center gap-0.5", className)}
    {...props}
  />
);

export type PromptInputButtonTooltip =
  | string
  | {
      content: ReactNode;
      shortcut?: string;
      side?: ComponentProps<typeof TooltipContent>["side"];
    };

export type PromptInputButtonProps = ComponentProps<typeof InputGroupButton> & {
  tooltip?: PromptInputButtonTooltip;
};

export const PromptInputButton = ({
  variant = "ghost",
  className,
  size,
  tooltip,
  ...props
}: PromptInputButtonProps) => {
  const newSize =
    size ?? (Children.count(props.children) > 1 ? "sm" : "icon-sm");

  const button = (
    <InputGroupButton
      className={cn(className)}
      size={newSize}
      type="button"
      variant={variant}
      {...props}
    />
  );

  if (!tooltip) {
    return button;
  }

  const tooltipContent =
    typeof tooltip === "string" ? tooltip : tooltip.content;
  const shortcut = typeof tooltip === "string" ? undefined : tooltip.shortcut;
  const side = typeof tooltip === "string" ? "top" : (tooltip.side ?? "top");

  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent side={side}>
        {tooltipContent}
        {shortcut && (
          <span className="ml-2 text-muted-foreground">{shortcut}</span>
        )}
      </TooltipContent>
    </Tooltip>
  );
};

export type PromptInputSubmitProps = ComponentProps<typeof InputGroupButton> & {
  status?: ChatStatus;
  onStop?: () => void;
};

export const PromptInputSubmit = ({
  className,
  variant = "default",
  size = "icon-sm",
  status,
  onStop,
  onClick,
  children,
  ...props
}: PromptInputSubmitProps) => {
  const isGenerating = status === "submitted" || status === "streaming";

  let Icon = <ArrowUpIcon className="size-3.5" />;

  if (status === "submitted") {
    Icon = <Spinner />;
  } else if (status === "streaming") {
    Icon = <SquareIcon className="size-3.5" />;
  } else if (status === "error") {
    Icon = <XIcon className="size-3.5" />;
  }

  const submitOrStopGeneration = useCallback<NonNullable<PromptInputSubmitProps["onClick"]>>(
    (e) => {
      if (isGenerating && onStop) {
        e.preventDefault();
        onStop();
        return;
      }
      onClick?.(e);
    },
    [isGenerating, onStop, onClick]
  );

  return (
    <InputGroupButton
      aria-label={isGenerating ? "Stop" : "Submit"}
      className={cn(
        "size-8 shrink-0 rounded-full shadow-none transition-opacity",
        "disabled:opacity-30",
        className,
      )}
      onClick={submitOrStopGeneration}
      size={size}
      type={isGenerating && onStop ? "button" : "submit"}
      variant={variant}
      {...props}
    >
      {children ?? Icon}
    </InputGroupButton>
  );
};
