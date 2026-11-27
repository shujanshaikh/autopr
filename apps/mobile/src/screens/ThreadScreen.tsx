import { api } from "@autopr/backend/convex/_generated/api";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { isNativeSandboxProvider } from "@autopr/config/sandbox-providers";
import { promptFilePart, type PromptFilePart } from "@autopr/shared/prompt-file-part";
import type { RunStreamError } from "@autopr/shared/run-stream";
import { useUploadFile } from "@convex-dev/r2/react";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { UIMessage } from "ai";
import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import { useConvex, useMutation, useQuery } from "convex/react";
import { Cause, Effect, Exit, Option, Schema, Stream, type Fiber } from "effect";
import {
  ArrowDown,
  FileDiff,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Settings2,
  TerminalSquare,
  Video,
  X,
} from "lucide-react-native";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  FlatList,
  InteractionManager,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import { threadApi } from "@autopr/shared/web-api";
import { GeneratedTitle } from "../api/schemas";
import { WebApi } from "../api/WebApi";
import { ErrorNotice, LoadingState } from "../components/ui";
import { Composer } from "../components/Composer";
import { KeyboardAvoidingScreen } from "../components/KeyboardAvoidingScreen";
import { GitHubIcon } from "../components/GitHubIcon";
import { GitMenu } from "../components/git/GitMenu";
import { GlassSurface } from "../components/GlassSurface";
import { SheetCard, SheetRow } from "../components/SheetList";
import type { MenuAnchor } from "../components/MenuSheet";
import { ModelMenu, ReasoningMenu } from "../components/ModelMenu";
import { AgentWorkingIndicator, ThreadMessage } from "../components/thread/ThreadMessage";
import { useAppTheme } from "../hooks/useAppTheme";
import { useThreadData } from "../hooks/useThreadData";
import { useThreadGitStatus } from "../hooks/useThreadGit";
import { useAgentModelChoice } from "../hooks/useAgentModelChoice";
import { extractDiffEntries } from "../lib/diff";
import { agentRunMessages, startAgentRun } from "../lib/agentStream";
import { reconcileThreadMessages, shouldReconnectAfterStreamError } from "../lib/threadStreamState";
import {
  firstUserMessageForTitle,
  MAX_THREAD_TITLE_ATTEMPTS,
  threadTitleRetryDelayMs,
} from "@autopr/shared/thread-title";
import {
  DEFAULT_CODEX_REASONING_EFFORT,
  formatCodexModelLabel,
  formatReasoningEffort,
} from "@autopr/backend/convex/lib/codexModels";
import { newId } from "../lib/newId";
import { useAppRuntime } from "../runtime";
import { ThreadStorage } from "../storage/ThreadStorage";
import type { RootStackParamList } from "../types";

type Props = NativeStackScreenProps<RootStackParamList, "Thread">;

type PendingImage = {
  id: string;
  uri: string;
  fileName: string;
  mediaType: string;
};

type OptimisticMessage = {
  messageId: string;
  role: "user";
  parts: UIMessage["parts"];
  createdAt: number;
};

type StreamingAssistantMessage = {
  messageId: string;
  role: "assistant";
  parts: UIMessage["parts"];
  createdAt: number;
};

type AgentStreamStatus = "idle" | "connecting" | "reconnecting" | "streaming";

/** The live stream fiber; `stopped` once this screen let go of it. */
type AgentStreamHandle = {
  fiber?: Fiber.Fiber<void, RunStreamError>;
  stopped: boolean;
};

type ComposerAttachment = {
  key: string;
  uri: string;
  filename: string;
  source: "pending" | "handoff";
  identity: string;
};

const attachmentKey = (attachment: ComposerAttachment) => attachment.key;

const ComposerAttachmentItem = memo(function ComposerAttachmentItem({
  attachment,
  onRemove,
}: {
  attachment: ComposerAttachment;
  onRemove: (source: ComposerAttachment["source"], identity: string) => void;
}) {
  const theme = useAppTheme();
  const remove = useCallback(
    () => onRemove(attachment.source, attachment.identity),
    [attachment.identity, attachment.source, onRemove],
  );
  return (
    <View style={styles.attachment}>
      <Image source={{ uri: attachment.uri }} style={styles.attachmentImage} />
      <Pressable
        accessibilityLabel={`Remove ${attachment.filename}`}
        onPress={remove}
        style={[styles.removeAttachment, { backgroundColor: theme.code }]}
      >
        <X color={theme.codeInk} size={13} />
      </Pressable>
    </View>
  );
});

export function ThreadScreen({ navigation, route }: Props) {
  const { projectId, threadId } = route.params;
  const theme = useAppTheme();
  const runtime = useAppRuntime();
  const { project, thread, messages, loading, hydrationError } = useThreadData(projectId, threadId);
  const initialSubmitPending = messages.length === 0 && Boolean(
    route.params.initialPrompt || route.params.initialFiles?.length,
  );
  const git = useThreadGitStatus(projectId, threadId, {
    enabled: Boolean(
      project?.sandboxStatus === "ready"
      && project.sandboxRuntimeStatus === "started"
      && thread
      && !thread.isLive
      && !initialSubmitPending
    ),
  });
  const refetchGit = git.refetch;
  const updateTitle = useMutation(api.threads.updateTitle);
  const setDemoEnabled = useMutation(api.threads.setDemoEnabled);
  const userSettings = useQuery(api.userSettings.get, {});
  const latestGitOperation = useQuery(api.threads.getLatestGitOperation, { threadId });
  const uploadImage = useUploadFile(api.imageUploads);
  const convex = useConvex();
  const [prompt, setPrompt] = useState(route.params.initialPrompt ?? "");
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const [handoffFiles, setHandoffFiles] = useState<PromptFilePart[]>(route.params.initialFiles ?? []);
  const [optimisticMessage, setOptimisticMessage] = useState<OptimisticMessage | null>(null);
  const [streamingAssistant, setStreamingAssistant] = useState<StreamingAssistantMessage | null>(null);
  const [streamStatus, setStreamStatus] = useState<AgentStreamStatus>("idle");
  const [activeRunStartedAt, setActiveRunStartedAt] = useState<number | undefined>();
  const [streamReconnectTick, setStreamReconnectTick] = useState(0);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [modelMenuAnchor, setModelMenuAnchor] = useState<MenuAnchor | null>(null);
  const [reasoningMenuAnchor, setReasoningMenuAnchor] = useState<MenuAnchor | null>(null);
  const [toolsVisible, setToolsVisible] = useState(false);
  const [gitMenuVisible, setGitMenuVisible] = useState(false);
  const [renameVisible, setRenameVisible] = useState(false);
  const [renameTitle, setRenameTitle] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);
  const [demoSaving, setDemoSaving] = useState(false);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const listRef = useRef<FlatList>(null);
  const autoSubmitRef = useRef(false);
  const sentAnyMessageRef = useRef(false);
  const appIsActiveRef = useRef(
    AppState.currentState !== "background" && AppState.currentState !== "inactive",
  );
  const streamRef = useRef<AgentStreamHandle | null>(null);
  const activeStreamRunIdRef = useRef<string | null>(null);
  const completedStreamRunIdRef = useRef<string | null>(null);
  /** A run whose stream failed permanently; it is retried only when the app returns to the foreground. */
  const failedStreamRunIdRef = useRef<string | null>(null);
  const timedRunIdRef = useRef<string | null>(null);
  const pendingRunStartedAtRef = useRef<number | null>(null);
  const assistantMessageIdsByRunRef = useRef<Map<string, string> | null>(null);
  assistantMessageIdsByRunRef.current ??= new Map<string, string>();
  const stoppedRunIdsRef = useRef<Set<string> | null>(null);
  stoppedRunIdsRef.current ??= new Set<string>();
  const messagesRef = useRef(messages);
  const pendingStreamMessageRef = useRef<StreamingAssistantMessage | null>(null);
  const streamRenderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const threadRunStateRef = useRef({
    currentRunId: thread?.currentRunId,
    isLive: Boolean(thread?.isLive),
  });
  const {
    provider: selectedProvider,
    model: selectedModel,
    modelOptions,
    reasoningOptions,
    reasoningEffort,
    connected: modelConnected,
    setModelChoice: setSelectedModelChoice,
    setReasoningChoice: setReasoningEffort,
  } = useAgentModelChoice(thread?.agentModel ? {
    modelId: thread.agentModel,
    provider: thread.agentProvider ?? "openai-codex",
    reasoningEffort: thread.agentReasoningEffort,
  } : undefined);
  const displayMessages = useMemo(() => {
    return reconcileThreadMessages({
      persistedMessages: messages,
      optimisticUserMessage: optimisticMessage,
      streamingAssistantMessage: streamingAssistant,
      allowPersistedPartRemoval: !thread?.isLive,
    });
  }, [messages, optimisticMessage, streamingAssistant, thread?.isLive]);
  const firstTitleMessage = useMemo(() => firstUserMessageForTitle(messages), [messages]);
  const [titleGeneration, setTitleGeneration] = useState({ threadId, attempt: 0 });
  const titleGenerationAttempt = titleGeneration.threadId === threadId
    ? titleGeneration.attempt
    : 0;
  const diffs = useMemo(() => extractDiffEntries(displayMessages), [displayMessages]);
  const currentRunCompletedLocally = Boolean(
    thread?.currentRunId
    && completedStreamRunIdRef.current === thread.currentRunId,
  );
  const currentRunStoppedLocally = Boolean(
    thread?.currentRunId
    && stoppedRunIdsRef.current?.has(thread.currentRunId),
  );
  const agentWorking = Boolean(
    !stopping
    && (
      (sending && pendingRunStartedAtRef.current !== null)
      || streamStatus !== "idle"
      || (thread?.isLive && !currentRunCompletedLocally && !currentRunStoppedLocally)
    ),
  );
  const running = Boolean(thread?.isLive || sending || stopping || streamStatus !== "idle");
  const activeRunId = thread?.currentRunId ?? activeStreamRunIdRef.current;
  const canStop = Boolean(activeRunId && agentWorking);
  const lastDisplayMessage = displayMessages.at(-1);
  const awaitingAssistant = agentWorking && lastDisplayMessage?.role !== "assistant";
  const composerAttachments = useMemo<ComposerAttachment[]>(() => [
    ...pendingImages.map((image) => ({
      key: `pending:${image.id}`,
      uri: image.uri,
      filename: image.fileName,
      source: "pending" as const,
      identity: image.id,
    })),
    ...handoffFiles.map((file) => ({
      key: `handoff:${file.providerMetadata.autopr.r2Key}`,
      uri: file.url,
      filename: file.filename,
      source: "handoff" as const,
      identity: file.providerMetadata.autopr.r2Key,
    })),
  ], [handoffFiles, pendingImages]);
  const removeComposerAttachment = useCallback((
    source: ComposerAttachment["source"],
    identity: string,
  ) => {
    if (source === "pending") {
      setPendingImages((current) => current.filter((image) => image.id !== identity));
    } else {
      setHandoffFiles((current) => current.filter(
        (file) => file.providerMetadata.autopr.r2Key !== identity,
      ));
    }
  }, []);
  const toggleDemo = useCallback(async () => {
    if (!thread || demoSaving) return;
    setDemoSaving(true);
    setSendError(null);
    try {
      await setDemoEnabled({ threadId, demoEnabled: !thread.demoEnabled });
    } catch (cause) {
      setSendError(cause instanceof Error ? cause.message : "Could not update demo recording.");
    } finally {
      setDemoSaving(false);
    }
  }, [demoSaving, setDemoEnabled, thread, threadId]);
  const renderComposerAttachment = useCallback(
    ({ item }: { item: ComposerAttachment }) => (
      <ComposerAttachmentItem attachment={item} onRemove={removeComposerAttachment} />
    ),
    [removeComposerAttachment],
  );

  const renderMessage = useCallback(({ item, index }: {
    item: (typeof displayMessages)[number];
    index: number;
  }) => (
    <ThreadMessage
      message={item}
      isLast={index === displayMessages.length - 1}
      isLive={agentWorking}
      runStartedAt={activeRunStartedAt}
      projectId={projectId}
      threadId={threadId}
    />
  ), [activeRunStartedAt, agentWorking, displayMessages.length, projectId, threadId]);

  const updateLatestPosition = useCallback((nativeEvent: {
    contentSize: { height: number };
    layoutMeasurement: { height: number };
    contentOffset: { y: number };
  }) => {
    const distance = nativeEvent.contentSize.height
      - nativeEvent.layoutMeasurement.height
      - nativeEvent.contentOffset.y;
    setAwayFromLatest(distance > 120);
  }, []);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useLayoutEffect(() => {
    threadRunStateRef.current = {
      currentRunId: thread?.currentRunId,
      isLive: Boolean(thread?.isLive),
    };
  }, [thread?.currentRunId, thread?.isLive]);

  useEffect(() => {
    const currentRunId = thread?.currentRunId;
    for (const runId of stoppedRunIdsRef.current ?? []) {
      if (runId !== currentRunId) stoppedRunIdsRef.current?.delete(runId);
    }
    for (const runId of assistantMessageIdsByRunRef.current?.keys() ?? []) {
      if (runId !== currentRunId) assistantMessageIdsByRunRef.current?.delete(runId);
    }
  }, [thread?.currentRunId]);

  useEffect(() => {
    const fiber = runtime.runFork(ThreadStorage.use((storage) => storage.draft(threadId)).pipe(
      Effect.matchEffect({
        // A restored draft must never win over a prompt this screen is already
        // carrying (a handoff prompt, or one the user has started typing) and
        // must never reappear after a message has been sent.
        onSuccess: Option.match({
          onNone: () => Effect.void,
          onSome: (draft) => Effect.sync(() => {
            if (!sentAnyMessageRef.current) setPrompt((current) => current.trim() ? current : draft);
          }),
        }),
        onFailure: () => Effect.sync(() => setSendError("The saved message draft could not be restored.")),
      }),
    ));
    return () => fiber.interruptUnsafe();
  }, [runtime, threadId]);

  const reviewDraft = route.params.reviewDraft;
  useEffect(() => {
    if (!reviewDraft) return;
    setPrompt((current) => current.trim() ? `${current}\n\n${reviewDraft}` : reviewDraft);
    navigation.setParams({ reviewDraft: undefined });
  }, [navigation, reviewDraft]);

  useEffect(() => {
    const timer = setTimeout(() => {
      runtime.runFork(ThreadStorage.use((storage) => storage.saveDraft(threadId, prompt)).pipe(Effect.ignore));
    }, 250);
    return () => clearTimeout(timer);
  }, [prompt, runtime, threadId]);

  useEffect(() => {
    if (displayMessages.length > 0) {
      const timer = setTimeout(() => {
        if (!awayFromLatest) listRef.current?.scrollToEnd({ animated: true });
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [awayFromLatest, displayMessages.length]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: thread?.title ?? route.params.title ?? "Conversation",
      headerTitle: () => (
        <View style={styles.headerTitle}>
          <Text numberOfLines={1} style={[styles.headerTitleText, { color: theme.ink }]}>
            {thread?.title ?? route.params.title ?? "Conversation"}
          </Text>
          <Text numberOfLines={1} style={[styles.headerSubtitle, { color: theme.muted }]}>
            {[project?.repoName, thread?.featureBranch ?? thread?.baseBranch].filter(Boolean).join(" · ")}
          </Text>
        </View>
      ),
      headerRight: () => (
        <GlassSurface radius={20} style={styles.headerActions} translucent>
          <Pressable
            accessibilityLabel="Review changes"
            onPress={() => navigation.navigate("Changes", { projectId, threadId, title: thread?.title })}
            style={({ pressed }) => [styles.headerButton, { opacity: pressed ? 0.55 : 1 }]}
          >
            <FileDiff color={theme.ink} size={18} />
            {diffs.length > 0 ? (
              <View style={[styles.headerBadge, { backgroundColor: theme.accent }]}>
                <Text style={[styles.headerBadgeText, { color: theme.accentInk }]}>{diffs.length}</Text>
              </View>
            ) : null}
          </Pressable>
          <Pressable
            accessibilityLabel="Git actions"
            onPress={() => setGitMenuVisible(true)}
            style={({ pressed }) => [styles.headerButton, { opacity: pressed ? 0.55 : 1 }]}
          >
            <GitHubIcon size={17} />
          </Pressable>
          <Pressable
            accessibilityLabel="More conversation actions"
            onPress={() => setToolsVisible(true)}
            style={({ pressed }) => [styles.headerButton, { opacity: pressed ? 0.55 : 1 }]}
          >
            <MoreHorizontal color={theme.ink} size={19} />
          </Pressable>
        </GlassSurface>
      ),
    });
  }, [
    diffs.length,
    navigation,
    project?.repoName,
    projectId,
    route.params.title,
    theme,
    thread,
    threadId,
  ]);

  const publishStreamingMessage = useCallback((message: StreamingAssistantMessage) => {
    pendingStreamMessageRef.current = message;
    if (streamRenderTimerRef.current) return;
    streamRenderTimerRef.current = setTimeout(() => {
      streamRenderTimerRef.current = null;
      const latest = pendingStreamMessageRef.current;
      if (latest) setStreamingAssistant(latest);
    }, 48);
  }, []);

  /** Lets go of the live stream: interrupting its fiber aborts the request. */
  const stopAgentStream = useCallback(() => {
    const handle = streamRef.current;
    streamRef.current = null;
    if (!handle) return;
    handle.stopped = true;
    handle.fiber?.interruptUnsafe();
  }, []);

  const beginAgentStream = useCallback((
    runId: string,
    startedAt?: number,
    assistantMessageId?: string,
  ) => {
    if (
      activeStreamRunIdRef.current === runId
      || completedStreamRunIdRef.current === runId
      || failedStreamRunIdRef.current === runId
      || stoppedRunIdsRef.current?.has(runId)
    ) {
      return;
    }

    stopAgentStream();
    if (streamReconnectTimerRef.current) {
      clearTimeout(streamReconnectTimerRef.current);
      streamReconnectTimerRef.current = null;
    }
    const handle: AgentStreamHandle = { stopped: false };
    const isCurrent = () => streamRef.current === handle && !handle.stopped;
    streamRef.current = handle;
    activeStreamRunIdRef.current = runId;
    if (timedRunIdRef.current !== runId) {
      timedRunIdRef.current = runId;
      setActiveRunStartedAt(pendingRunStartedAtRef.current ?? startedAt ?? Date.now());
      pendingRunStartedAtRef.current = null;
    }
    if (assistantMessageId) {
      assistantMessageIdsByRunRef.current?.set(runId, assistantMessageId);
    }
    setStreamStatus("connecting");

    const lastMessage = messagesRef.current.at(-1);
    const lastAssistant = lastMessage?.role === "assistant"
      ? lastMessage
      : undefined;
    const resolvedAssistantMessageId = assistantMessageId
      ?? assistantMessageIdsByRunRef.current?.get(runId)
      ?? lastAssistant?.messageId;
    const initialMessage = resolvedAssistantMessageId
      ? {
          id: resolvedAssistantMessageId,
          role: "assistant" as const,
          // Indexed reconnects replay from chunk zero. Seed only the stable ID
          // so persisted partial parts are not duplicated by replayed deltas.
          parts: [] as UIMessage["parts"],
        }
      : undefined;

    const fiber = runtime.runFork(agentRunMessages({
      projectId,
      threadId,
      runId,
      initialMessage,
      onStatus: (status) => Effect.sync(() => {
        if (isCurrent()) setStreamStatus(status);
      }),
    }).pipe(Stream.runForEach((message) => Effect.sync(() => {
      if (!isCurrent()) return;
      setSendError(null);
      publishStreamingMessage({
        messageId: message.id || resolvedAssistantMessageId || `stream:${runId}`,
        role: "assistant",
        parts: message.parts,
        createdAt: Date.now(),
      });
    }))));
    handle.fiber = fiber;

    fiber.addObserver((exit) => {
      if (Exit.isSuccess(exit)) {
        if (isCurrent()) {
          if (streamRenderTimerRef.current) {
            clearTimeout(streamRenderTimerRef.current);
            streamRenderTimerRef.current = null;
          }
          const latest = pendingStreamMessageRef.current;
          if (latest) setStreamingAssistant(latest);
          completedStreamRunIdRef.current = runId;
        }
      } else if (!Cause.hasInterruptsOnly(exit.cause)) {
        const error = Cause.findErrorOption(exit.cause);
        if (Option.isSome(error) && !shouldReconnectAfterStreamError(error.value)) failedStreamRunIdRef.current = runId;
        if (isCurrent()) {
          const cause = Cause.squash(exit.cause);
          setSendError(cause instanceof Error ? cause.message : "The live response disconnected.");
        }
      }

      if (streamRef.current === handle && activeStreamRunIdRef.current === runId) {
        const shouldReconnect = (
          !handle.stopped
          && completedStreamRunIdRef.current !== runId
          && failedStreamRunIdRef.current !== runId
          && !stoppedRunIdsRef.current?.has(runId)
          && appIsActiveRef.current
          && threadRunStateRef.current.isLive
          && threadRunStateRef.current.currentRunId === runId
        );
        streamRef.current = null;
        activeStreamRunIdRef.current = null;
        setStreamStatus("idle");
        if (shouldReconnect) {
          streamReconnectTimerRef.current = setTimeout(() => {
            streamReconnectTimerRef.current = null;
            setStreamReconnectTick((value) => value + 1);
          }, 1_000);
        }
      }
    });
  }, [projectId, publishStreamingMessage, runtime, stopAgentStream, threadId]);

  useEffect(() => {
    if (thread?.isLive && thread.currentRunId) {
      if (!appIsActiveRef.current) return;
      if (streamReconnectTimerRef.current) return;
      beginAgentStream(thread.currentRunId, thread.updatedAt);
      return;
    }
    if (!thread?.isLive) {
      // The POST response can arrive just before the Convex subscription marks
      // the run live. Keep that locally-started stream attached during the gap.
      if (activeStreamRunIdRef.current) return;
      stopAgentStream();
      activeStreamRunIdRef.current = null;
      setStreamStatus("idle");
      if (!sending && !stopping) {
        timedRunIdRef.current = null;
        pendingRunStartedAtRef.current = null;
        setActiveRunStartedAt(undefined);
      }
    }
  }, [
    beginAgentStream,
    sending,
    stopAgentStream,
    stopping,
    streamReconnectTick,
    streamStatus,
    thread?.currentRunId,
    thread?.isLive,
    thread?.updatedAt,
  ]);

  useEffect(() => {
    if (
      thread?.title !== DEFAULT_THREAD_TITLE
      || !firstTitleMessage
      || titleGenerationAttempt >= MAX_THREAD_TITLE_ATTEMPTS
    ) {
      return;
    }

    const fiber = runtime.runFork(Effect.gen(function* () {
      yield* Effect.sleep(threadTitleRetryDelayMs(titleGenerationAttempt));
      const outcome = yield* WebApi.use((api) => api.post(
        threadApi(projectId, threadId),
        { action: "generate_title", message: firstTitleMessage },
        GeneratedTitle,
        { timeout: null },
      )).pipe(
        Effect.map((body) => body.title ? "titled" : "retry"),
        Effect.catchTag("WebApiError", (error) => Effect.succeed(error.retryable ? "retry" : "give-up")),
      );
      if (outcome === "titled") return;
      yield* Effect.sync(() => setTitleGeneration({
        threadId,
        attempt: outcome === "retry" ? titleGenerationAttempt + 1 : MAX_THREAD_TITLE_ATTEMPTS,
      }));
    }));

    return () => fiber.interruptUnsafe();
  }, [
    firstTitleMessage,
    projectId,
    runtime,
    thread?.title,
    threadId,
    titleGenerationAttempt,
  ]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      const isActive = state === "active";
      appIsActiveRef.current = isActive;
      if (isActive && thread?.isLive && thread.currentRunId) {
        failedStreamRunIdRef.current = null;
        setStreamReconnectTick((value) => value + 1);
        return;
      }
      if (!isActive && activeStreamRunIdRef.current) {
        stopAgentStream();
        activeStreamRunIdRef.current = null;
        setStreamStatus("idle");
      }
    });
    return () => subscription.remove();
  }, [stopAgentStream, thread?.currentRunId, thread?.isLive]);

  useEffect(() => () => {
    stopAgentStream();
    if (streamRenderTimerRef.current) clearTimeout(streamRenderTimerRef.current);
    if (streamReconnectTimerRef.current) clearTimeout(streamReconnectTimerRef.current);
  }, [stopAgentStream]);

  const chooseImage = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      quality: 0.85,
      allowsMultipleSelection: true,
      selectionLimit: Math.max(1, 6 - pendingImages.length),
    });
    if (result.canceled) return;
    setPendingImages((current) => [
      ...current,
      ...result.assets.map((asset, index) => ({
        id: `${Date.now()}:${index}:${asset.assetId ?? asset.uri}`,
        uri: asset.uri,
        fileName: asset.fileName ?? `image-${Date.now()}-${index + 1}.jpg`,
        mediaType: asset.mimeType ?? "image/jpeg",
      })),
    ].slice(0, 6));
  };

  const send = async (initial?: {
    text?: string;
    files?: PromptFilePart[];
  }) => {
    const text = (initial?.text ?? prompt).trim();
    const attachedImages = pendingImages;
    const initialFiles = initial?.files ?? (messages.length === 0 ? handoffFiles : []);
    if (
      (!text && attachedImages.length === 0 && initialFiles.length === 0)
      || running
      || demoSaving
      || !thread
      || !project
    ) return;
    setSending(true);
    setSendError(null);
    setStreamingAssistant(null);
    pendingStreamMessageRef.current = null;
    if (streamRenderTimerRef.current) {
      clearTimeout(streamRenderTimerRef.current);
      streamRenderTimerRef.current = null;
    }
    // Empty the composer before the request resolves so the prompt and its saved
    // draft never sit in the box while the agent already runs with that text.
    sentAnyMessageRef.current = true;
    setPrompt("");
    setPendingImages([]);
    setHandoffFiles([]);
    runtime.runFork(ThreadStorage.use((storage) => storage.saveDraft(threadId, "")).pipe(Effect.ignore));
    try {
      const parts: UIMessage["parts"] = [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...initialFiles,
      ];
      const uploadedImages = await Promise.all(attachedImages.map(async (image) => {
        const imageResponse = await fetch(image.uri);
        if (!imageResponse.ok) throw new Error(`The selected image ${image.fileName} could not be read.`);
        const blob = await imageResponse.blob();
        const file = Object.assign(blob, {
          name: image.fileName,
          lastModified: Date.now(),
        }) as File;
        const key = await uploadImage(file);
        const url = await convex.query(api.imageUploads.getUrl, { key });
        return promptFilePart({ filename: image.fileName, mediaType: image.mediaType, url, r2Key: key });
      }));
      parts.push(...uploadedImages);

      const messageId = newId();
      const runStartedAt = Date.now();
      pendingRunStartedAtRef.current = runStartedAt;
      setActiveRunStartedAt(runStartedAt);
      setOptimisticMessage({ messageId, role: "user", parts, createdAt: Date.now() });
      const run = await runtime.runPromise(startAgentRun(projectId, threadId, {
        message: { id: messageId, role: "user", parts },
        provider: selectedProvider,
        ...(selectedModel ? { model: selectedModel } : {}),
        reasoningEffort,
      }));
      beginAgentStream(run.runId, runStartedAt, Option.getOrUndefined(run.assistantMessageId));
    } catch (error) {
      pendingRunStartedAtRef.current = null;
      timedRunIdRef.current = null;
      setActiveRunStartedAt(undefined);
      setOptimisticMessage(null);
      setSendError(error instanceof Error ? error.message : "Could not send the message.");
      // Hand the message back so a failed send is never silently lost, without
      // overwriting anything typed while the request was in flight.
      setPrompt((current) => current.trim() ? current : text);
      setPendingImages((current) => current.length > 0 ? current : attachedImages);
      setHandoffFiles((current) => current.length > 0 ? current : initialFiles);
    } finally {
      setSending(false);
    }
  };

  const stop = async () => {
    const runId = thread?.currentRunId ?? activeStreamRunIdRef.current;
    if (!runId || stopping) return;
    setStopping(true);
    setSendError(null);
    stoppedRunIdsRef.current?.add(runId);
    stopAgentStream();
    if (activeStreamRunIdRef.current === runId) {
      activeStreamRunIdRef.current = null;
      setStreamStatus("idle");
    }
    if (streamReconnectTimerRef.current) {
      clearTimeout(streamReconnectTimerRef.current);
      streamReconnectTimerRef.current = null;
    }
    if (streamRenderTimerRef.current) {
      clearTimeout(streamRenderTimerRef.current);
      streamRenderTimerRef.current = null;
    }
    const finalAssistant = pendingStreamMessageRef.current ?? streamingAssistant;
    if (finalAssistant) setStreamingAssistant(finalAssistant);
    try {
      await runtime.runPromise(WebApi.use((api) => api.post(
        threadApi(projectId, threadId, `/agent/${encodeURIComponent(runId)}`),
        finalAssistant ? { assistantMessage: { id: finalAssistant.messageId, parts: finalAssistant.parts } } : {},
        Schema.Unknown,
        { timeout: null },
      )));
    } catch (error) {
      stoppedRunIdsRef.current?.delete(runId);
      if (thread?.isLive) {
        beginAgentStream(runId, activeRunStartedAt);
      }
      setSendError(error instanceof Error ? error.message : "The active run could not be stopped.");
    } finally {
      setStopping(false);
    }
  };

  useEffect(() => {
    if (
      autoSubmitRef.current
      || loading
      || messages.length > 0
      || !thread
      || !project
      || project.sandboxStatus !== "ready"
      || modelConnected !== true
      || (!route.params.initialPrompt && !route.params.initialFiles?.length)
    ) {
      return;
    }
    autoSubmitRef.current = true;
    // The storage claim is the double-submit guard. This effect re-runs
    // whenever the thread document changes, so the send itself must not be
    // tied to the lifetime of a single effect pass.
    const fiber = runtime.runFork(ThreadStorage.use((storage) => storage.claimInitialSubmit(threadId)).pipe(
      Effect.flatMap((claimed) => claimed
        ? Effect.sync(() => void send({ text: route.params.initialPrompt, files: route.params.initialFiles }))
        : Effect.void),
    ));
    return () => fiber.interruptUnsafe();
  }, [modelConnected, loading, messages.length, project, route.params.initialFiles, route.params.initialPrompt, runtime, thread, threadId]);

  if (loading) return <LoadingState label="Loading conversation…" />;
  if (!project || !thread || thread.projectId !== projectId) {
    return <ErrorNotice message="This conversation was not found." />;
  }

  const canChat = Boolean(project.sandboxStatus === "ready" && modelConnected);
  const composerPlaceholder = canChat
    ? messages.length > 0 ? "Add a follow-up…" : "Describe a task…"
    : modelConnected === false ? "Connect the model provider in Settings" : "Workspace unavailable";
  const hasComposerContent = Boolean(prompt.trim())
    || pendingImages.length > 0
    || handoffFiles.length > 0;
  return (
    <KeyboardAvoidingScreen style={[styles.screen, { backgroundColor: theme.screen }]}>
      {(hydrationError || sendError || thread.agentRunIssue?.message || thread.workflowIssue?.message || git.error) ? (
        <View style={styles.errorWrap}>
          <ErrorNotice message={
            hydrationError
              ?? sendError
              ?? thread.agentRunIssue?.message
              ?? thread.workflowIssue?.message
              ?? git.error?.message
              ?? "Something went wrong."
          } />
        </View>
      ) : null}

      {displayMessages.length === 0 ? (
        <View style={styles.threadEmpty} />
      ) : (
        <View style={styles.feed}>
          <FlatList
            ref={listRef}
            data={displayMessages}
            keyExtractor={(message) => message.messageId}
            contentContainerStyle={styles.messages}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            onContentSizeChange={() => {
              if (!awayFromLatest) listRef.current?.scrollToEnd({ animated: false });
            }}
            onMomentumScrollEnd={({ nativeEvent }) => updateLatestPosition(nativeEvent)}
            onScrollEndDrag={({ nativeEvent }) => updateLatestPosition(nativeEvent)}
            renderItem={renderMessage}
            ListFooterComponent={awaitingAssistant
              ? <AgentWorkingIndicator startedAt={activeRunStartedAt} />
              : null}
          />
          {awayFromLatest ? (
            <Pressable
              accessibilityLabel="Scroll to latest message"
              onPress={() => {
                listRef.current?.scrollToEnd({ animated: true });
                setAwayFromLatest(false);
              }}
              style={[
                styles.latestButton,
                {
                  backgroundColor: theme.surfaceRaised,
                  borderColor: theme.line,
                  boxShadow: "0 3px 8px rgba(0,0,0,0.12)",
                },
              ]}
            >
              <ArrowDown color={theme.ink} size={17} />
            </Pressable>
          ) : null}
        </View>
      )}

      <View style={[styles.composerWrap, { backgroundColor: theme.screen }]}>
        <Composer
          attachments={composerAttachments.length > 0 ? (
            <FlatList
              horizontal
              data={composerAttachments}
              keyExtractor={attachmentKey}
              renderItem={renderComposerAttachment}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.attachments}
              style={styles.attachmentList}
            />
          ) : null}
          canSend={hasComposerContent && canChat && !demoSaving && !running}
          editable={canChat}
          hasAttachments={composerAttachments.length > 0}
          modelLabel={formatCodexModelLabel(selectedModel)}
          onAddImage={() => void chooseImage()}
          onChangeText={setPrompt}
          onPressModel={setModelMenuAnchor}
          onPressReasoning={reasoningOptions.length > 0 ? setReasoningMenuAnchor : undefined}
          onSend={() => void send()}
          onStop={() => void stop()}
          placeholder={composerPlaceholder}
          reasoningLabel={reasoningEffort ? formatReasoningEffort(reasoningEffort) : "Default"}
          sending={sending}
          showStop={canStop || stopping}
          stopping={stopping}
          value={prompt}
        />
        {latestGitOperation?.status === "running" || latestGitOperation?.status === "failed" ? (
          <View style={[
            styles.gitOperation,
            { backgroundColor: latestGitOperation.status === "failed" ? theme.dangerSoft : theme.accentSoft },
          ]}>
            <View style={[
              styles.gitOperationDot,
              { backgroundColor: latestGitOperation.status === "failed" ? theme.danger : theme.accent },
            ]} />
            <Text numberOfLines={2} style={[
              styles.gitOperationText,
              { color: latestGitOperation.status === "failed" ? theme.danger : theme.ink },
            ]}>
              {latestGitOperation.status === "failed"
                ? latestGitOperation.failure?.message ?? "Git operation failed"
                : `${latestGitOperation.currentPhase?.replace(/_/g, " ") ?? latestGitOperation.requestedAction.replace(/_/g, " ")}…`}
            </Text>
          </View>
        ) : null}

      </View>
      <GitMenu
        onClose={() => setGitMenuVisible(false)}
        onOpenCommit={() => navigation.navigate("GitCommit", { projectId, threadId, title: thread.title })}
        onOpenOverview={() => navigation.navigate("GitActions", { projectId, threadId, title: thread.title })}
        onOpenReview={() => navigation.navigate("Changes", { projectId, threadId, title: thread.title })}
        projectId={projectId}
        threadId={threadId}
        title={thread.featureBranch ?? thread.baseBranch}
        visible={gitMenuVisible}
      />
      <ModelMenu
        anchor={modelMenuAnchor}
        models={modelOptions}
        onClose={() => setModelMenuAnchor(null)}
        onSelectModel={setSelectedModelChoice}
        selectedModel={selectedModel}
        visible={modelMenuAnchor !== null}
      />
      <ReasoningMenu
        anchor={reasoningMenuAnchor}
        efforts={reasoningOptions}
        onClose={() => setReasoningMenuAnchor(null)}
        onSelectEffort={setReasoningEffort}
        selectedEffort={reasoningEffort ?? DEFAULT_CODEX_REASONING_EFFORT}
        visible={reasoningMenuAnchor !== null}
      />
      <Modal
        animationType="slide"
        onRequestClose={() => setToolsVisible(false)}
        transparent
        visible={toolsVisible}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            accessibilityLabel="Close conversation tools"
            onPress={() => setToolsVisible(false)}
            style={StyleSheet.absoluteFill}
          />
          <View style={[styles.toolsCard, { backgroundColor: theme.surfaceRaised, borderColor: theme.line }]}>
            <View style={styles.toolsHeading}>
              <Text style={[styles.toolsTitle, { color: theme.ink }]}>Conversation tools</Text>
              <Text style={[styles.toolsBody, { color: theme.muted }]}>
                Manage this thread and its workspace.
              </Text>
            </View>
            <SheetCard>
              {[
                {
                  key: "rename",
                  title: "Rename conversation",
                  subtitle: "Give this thread a title that describes the outcome",
                  icon: Pencil,
                  onPress: () => {
                    setToolsVisible(false);
                    InteractionManager.runAfterInteractions(() => {
                      setRenameTitle(thread?.title ?? "");
                      setRenameVisible(true);
                    });
                  },
                },
                ...(userSettings?.demoRecordingExperimentEnabled && thread?.agentSettings?.computerUseEnabled !== false ? [{
                  key: "demo",
                  title: thread?.demoEnabled ? "Disable demo recording" : "Enable demo recording",
                  subtitle: thread?.demoEnabled
                    ? "Stop capturing a screen walkthrough of this run"
                    : "Capture a screen walkthrough while the agent works",
                  icon: Video,
                  onPress: () => {
                    setToolsVisible(false);
                    void toggleDemo();
                  },
                }] : []),
                // Sandbox SDK providers have no terminal previews or project env vars.
                ...(isNativeSandboxProvider(project?.sandboxProvider) ? [{
                  key: "environment",
                  title: "Environment variables",
                  subtitle: "Review and rotate the values mounted in this sandbox",
                  icon: Settings2,
                  onPress: () => {
                    setToolsVisible(false);
                    navigation.navigate("Environment", { projectId, title: project?.repoName });
                  },
                }, {
                  key: "terminal",
                  title: "Open terminal",
                  subtitle: "Run commands directly against the workspace",
                  icon: TerminalSquare,
                  onPress: () => {
                    setToolsVisible(false);
                    navigation.navigate("Terminal", { projectId, threadId, title: thread?.title });
                  },
                }] : []),
                {
                  key: "refresh",
                  title: "Refresh Git status",
                  subtitle: "Re-read the branch, remote, and working tree",
                  icon: RefreshCw,
                  onPress: () => {
                    setToolsVisible(false);
                    void refetchGit();
                  },
                },
              ].map((action, index) => (
                <SheetRow
                  first={index === 0}
                  icon={action.icon}
                  key={action.key}
                  onPress={action.onPress}
                  subtitle={action.subtitle}
                  title={action.title}
                />
              ))}
            </SheetCard>
            <Pressable
              accessibilityRole="button"
              onPress={() => setToolsVisible(false)}
              style={[styles.toolsCancel, { backgroundColor: theme.surfaceSoft }]}
            >
              <Text style={[styles.toolsCancelText, { color: theme.muted }]}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
      <Modal
        animationType="fade"
        onRequestClose={() => setRenameVisible(false)}
        transparent
        visible={renameVisible}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          style={styles.modalBackdrop}
        >
          <Pressable
            accessibilityLabel="Close rename conversation"
            onPress={() => setRenameVisible(false)}
            style={StyleSheet.absoluteFill}
          />
          <View style={[styles.renameCard, { backgroundColor: theme.surfaceRaised, borderColor: theme.line }]}>
            <View style={styles.renameHeading}>
              <View style={[styles.renameIcon, { backgroundColor: theme.accentSoft }]}>
                <Pencil color={theme.accentOn} size={17} />
              </View>
              <View style={styles.renameCopy}>
                <Text style={[styles.renameTitle, { color: theme.ink }]}>Rename conversation</Text>
                <Text style={[styles.renameBody, { color: theme.muted }]}>Use a short title that describes the outcome.</Text>
              </View>
            </View>
            <TextInput
              accessibilityLabel="Conversation title"
              autoFocus
              maxLength={120}
              onChangeText={setRenameTitle}
              placeholder="Conversation title"
              placeholderTextColor={theme.faint}
              returnKeyType="done"
              value={renameTitle}
              onSubmitEditing={() => {
                if (!renameTitle.trim() || renameSaving) return;
                setRenameSaving(true);
                void updateTitle({ threadId, title: renameTitle.trim() })
                  .then(() => setRenameVisible(false))
                  .catch((cause) => setSendError(
                    cause instanceof Error ? cause.message : "Could not rename the conversation.",
                  ))
                  .finally(() => setRenameSaving(false));
              }}
              style={[styles.renameInput, { color: theme.ink, backgroundColor: theme.surface, borderColor: theme.strongLine }]}
            />
            <View style={styles.renameActions}>
              <Pressable
                onPress={() => setRenameVisible(false)}
                style={[styles.renameButton, { backgroundColor: theme.surfaceSoft }]}
              >
                <Text style={[styles.renameButtonText, { color: theme.muted }]}>Cancel</Text>
              </Pressable>
              <Pressable
                disabled={!renameTitle.trim() || renameSaving}
                onPress={() => {
                  setRenameSaving(true);
                  void updateTitle({ threadId, title: renameTitle.trim() })
                    .then(() => setRenameVisible(false))
                    .catch((cause) => setSendError(
                      cause instanceof Error ? cause.message : "Could not rename the conversation.",
                    ))
                    .finally(() => setRenameSaving(false));
                }}
                style={[
                  styles.renameButton,
                  { backgroundColor: theme.accent, opacity: !renameTitle.trim() || renameSaving ? 0.45 : 1 },
                ]}
              >
                <Text style={[styles.renameButtonText, { color: theme.accentInk }]}>
                  {renameSaving ? "Saving…" : "Save"}
                </Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </KeyboardAvoidingScreen>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  headerTitle: { width: 136, minWidth: 0 },
  headerTitleText: { fontFamily: "DMSans_700Bold", fontSize: 15, letterSpacing: -0.25 },
  headerSubtitle: { fontFamily: "DMSans_400Regular", fontSize: 11, marginTop: 1 },
  headerActions: { paddingHorizontal: 2, flexDirection: "row", alignItems: "center", gap: 1 },
  headerButton: { width: 34, height: 36, alignItems: "center", justifyContent: "center" },
  headerBadge: {
    position: "absolute",
    right: 1,
    top: 1,
    minWidth: 15,
    height: 15,
    borderRadius: 8,
    paddingHorizontal: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  headerBadgeText: { fontFamily: "DMSans_700Bold", fontSize: 8 },
  errorWrap: { paddingHorizontal: 12, paddingTop: 10 },
  threadEmpty: { flex: 1 },
  feed: { flex: 1 },
  messages: { paddingHorizontal: 20, paddingTop: 22, paddingBottom: 28 },
  latestButton: {
    position: "absolute",
    right: 16,
    bottom: 10,
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  composerWrap: { paddingHorizontal: 12, paddingTop: 7, paddingBottom: 8 },
  attachmentList: { flexGrow: 0 },
  attachments: { gap: 8, paddingRight: 4, paddingBottom: 11 },
  attachment: { marginRight: 2 },
  attachmentImage: { width: 64, height: 64, borderRadius: 8 },
  removeAttachment: { position: "absolute", right: -5, top: -5, width: 22, height: 22, borderRadius: 999, alignItems: "center", justifyContent: "center" },
  gitOperation: { minHeight: 35, marginTop: 6, borderRadius: 8, paddingHorizontal: 10, flexDirection: "row", alignItems: "center", gap: 8 },
  gitOperationDot: { width: 7, height: 7, borderRadius: 99 },
  gitOperationText: { flex: 1, fontFamily: "DMSans_500Medium", fontSize: 10, textTransform: "capitalize" },
  modalBackdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.38)", padding: 14 },
  toolsCard: { borderWidth: 1, borderRadius: 22, padding: 12, gap: 10, marginBottom: 6 },
  toolsHeading: { paddingHorizontal: 6, paddingTop: 4, paddingBottom: 2 },
  toolsTitle: { fontFamily: "DMSans_700Bold", fontSize: 18, letterSpacing: -0.4 },
  toolsBody: { fontFamily: "DMSans_400Regular", fontSize: 13, marginTop: 4 },
  toolsCancel: { minHeight: 48, borderRadius: 18, alignItems: "center", justifyContent: "center" },
  toolsCancelText: { fontFamily: "DMSans_500Medium", fontSize: 14 },
  renameCard: { borderWidth: 1, borderRadius: 18, padding: 15, gap: 14, marginBottom: 6 },
  renameHeading: { flexDirection: "row", alignItems: "center", gap: 10 },
  renameIcon: { width: 38, height: 38, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  renameCopy: { flex: 1, minWidth: 0 },
  renameTitle: { fontFamily: "DMSans_700Bold", fontSize: 14 },
  renameBody: { fontFamily: "DMSans_400Regular", fontSize: 10, lineHeight: 15, marginTop: 3 },
  renameInput: { height: 48, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, fontFamily: "DMSans_500Medium", fontSize: 13 },
  renameActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
  renameButton: { minWidth: 82, height: 40, borderRadius: 11, paddingHorizontal: 14, alignItems: "center", justifyContent: "center" },
  renameButtonText: { fontFamily: "DMSans_500Medium", fontSize: 11 },
});
