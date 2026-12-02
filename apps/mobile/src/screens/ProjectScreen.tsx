import { api } from "@autopr/backend/convex/_generated/api";
import { useUploadFile } from "@convex-dev/r2/react";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import { useAction, useConvex, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitPullRequest,
  MessageSquare,
  MoreHorizontal,
  Search,
  Trash2,
  Video,
  X,
} from "lucide-react-native";
import { memo, useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import {
  Alert,
  FlatList,
  InteractionManager,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Composer } from "../components/Composer";
import type { MenuAnchor } from "../components/MenuSheet";
import { ModelMenu, ReasoningMenu } from "../components/ModelMenu";
import { EmptyState, ErrorNotice, LoadingState, SecondaryButton, StatusPill } from "../components/ui";
import { useAppTheme } from "../hooks/useAppTheme";
import { MODEL_ISSUE_COPY, useAgentModelChoice } from "../hooks/useAgentModelChoice";
import { useAppRuntime } from "../runtime";
import { ThreadStorage } from "../storage/ThreadStorage";
import { formatReasoningEffort } from "@autopr/backend/convex/lib/agentModels";
import type { RootStackParamList } from "../types";
import { promptFilePart, type PromptFilePart } from "@autopr/shared/prompt-file-part";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { DEFAULT_THREAD_TITLE, projectCheckedOutBranch } from "@autopr/backend/convex/lib/threadWorktree";
import { type AutopilotState, autopilotStatus } from "@autopr/backend/convex/lib/autopilot";

type Props = NativeStackScreenProps<RootStackParamList, "Project">;

type PendingImage = {
  id: string;
  uri: string;
  fileName: string;
  mediaType: string;
};

const QUICK_ACTIONS = [
  "Summarize latest changes",
  "Review my latest PR",
  "Suggest a new feature",
  "Create a task for…",
] as const;

function PullRequestPill({ number, autopilot }: { number: number; autopilot?: AutopilotState }) {
  const status = autopilot?.enabled ? autopilotStatus(autopilot) : undefined;
  return status
    ? <StatusPill label={`PR #${number} · ${status.label}`} tone={status.tone} />
    : <StatusPill label={`PR #${number}`} tone="accent" />;
}

const PromptImageItem = memo(function PromptImageItem({
  image,
  onRemove,
}: {
  image: PendingImage;
  onRemove: (imageId: string) => void;
}) {
  const theme = useAppTheme();
  const remove = useCallback(() => onRemove(image.id), [image.id, onRemove]);
  return (
    <View>
      <Image source={{ uri: image.uri }} style={styles.promptImage} />
      <Pressable
        accessibilityLabel={`Remove ${image.fileName}`}
        onPress={remove}
        style={[styles.removeImage, { backgroundColor: theme.code }]}
      >
        <X color={theme.codeInk} size={12} />
      </Pressable>
    </View>
  );
});

type ProjectThread = FunctionReturnType<typeof api.threads.listByProject>[number];

type ThreadFilter = "active" | "archived" | "all";

type AgentModelChoice = ReturnType<typeof useAgentModelChoice>;

type ThreadMenuTarget = {
  threadId: string;
  title: string;
  archived: boolean;
};

function errorMessage(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

function threadMatches(thread: ProjectThread, threadFilter: ThreadFilter, query: string) {
  const archived = isThreadSettled(thread);
  const matchesFilter = threadFilter === "all"
    || (threadFilter === "archived" ? archived : !archived);
  const matchesSearch = !query || [
    thread.title,
    thread.featureBranch,
    thread.baseBranch,
  ].some((value) => value?.toLowerCase().includes(query));
  return matchesFilter && matchesSearch;
}

function pendingImagesFromAssets(assets: ImagePicker.ImagePickerAsset[]) {
  return assets.map((asset, index) => ({
    id: `${Date.now()}:${index}:${asset.assetId ?? asset.uri}`,
    uri: asset.uri,
    fileName: asset.fileName ?? `image-${Date.now()}-${index + 1}.jpg`,
    mediaType: asset.mimeType ?? "image/jpeg",
  }));
}

function promptPlaceholderFor(modelIssue: AgentModelChoice["issue"], repoName: string) {
  return modelIssue ? MODEL_ISSUE_COPY[modelIssue] : `Ask ${repoName || "the agent"} anything…`;
}

function usePromptImages() {
  const uploadImage = useUploadFile(api.imageUploads);
  const convex = useConvex();
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const removePromptImage = useCallback((imageId: string) => {
    setPendingImages((current) => current.filter((image) => image.id !== imageId));
  }, []);
  const renderPromptImage = useCallback(
    ({ item }: { item: PendingImage }) => <PromptImageItem image={item} onRemove={removePromptImage} />,
    [removePromptImage],
  );

  const chooseImages = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      quality: 0.85,
      allowsMultipleSelection: true,
      selectionLimit: 6,
    });
    if (result.canceled) return;
    setPendingImages((current) => [
      ...current,
      ...pendingImagesFromAssets(result.assets),
    ].slice(0, 6));
  };

  const uploadPendingImages = async (): Promise<PromptFilePart[]> => await Promise.all(pendingImages.map(async (image) => {
    const imageResponse = await fetch(image.uri);
    if (!imageResponse.ok) throw new Error(`Could not read ${image.fileName}.`);
    const blob = await imageResponse.blob();
    const file = Object.assign(blob, { name: image.fileName, lastModified: Date.now() }) as File;
    const key = await uploadImage(file);
    const url = await convex.query(api.imageUploads.getUrl, { key });
    return promptFilePart({ filename: image.fileName, mediaType: image.mediaType, url, r2Key: key });
  }));

  return { pendingImages, setPendingImages, renderPromptImage, chooseImages, uploadPendingImages };
}

export function ProjectScreen({ navigation, route }: Props) {
  const { projectId } = route.params;
  const theme = useAppTheme();
  const appRuntime = useAppRuntime();
  const project = useQuery(api.projects.get, { projectId });
  const threads = useQuery(api.threads.listByProject, { projectId });
  const createThread = useMutation(api.threads.create);
  const setSettlement = useMutation(api.threads.setSettlement);
  const markOpened = useMutation(api.projects.markOpened);
  const removeProject = useAction(api.projectActions.removeWithSandbox);
  const removeThread = useAction(api.projectActions.removeThreadWithWorktree);
  const userSettings = useQuery(api.userSettings.get, {});
  const { pendingImages, setPendingImages, renderPromptImage, chooseImages, uploadPendingImages } = usePromptImages();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [threadFilter, setThreadFilter] = useState<ThreadFilter>("active");
  const [prompt, setPrompt] = useState("");
  const [demoChoice, setDemoEnabled] = useState<boolean>();
  const demoEnabled = demoChoice ?? project?.agentSettings?.demoEnabled ?? false;
  const [modelMenuAnchor, setModelMenuAnchor] = useState<MenuAnchor | null>(null);
  const [reasoningMenuAnchor, setReasoningMenuAnchor] = useState<MenuAnchor | null>(null);
  const [threadMenuTarget, setThreadMenuTarget] = useState<ThreadMenuTarget | null>(null);

  const {
    provider: selectedProvider,
    model: selectedModel,
    modelKey: selectedModelKey,
    modelLabel,
    modelOptions,
    reasoningOptions,
    defaultReasoningEffort,
    reasoningEffort,
    connected: modelConnected,
    issue: modelIssue,
    setModelChoice: setSelectedModelChoice,
    setReasoningChoice: setReasoningEffort,
  } = useAgentModelChoice(project?.agentSettings?.model);

  useEffect(() => {
    if (project?.projectId) void markOpened({ projectId: project.projectId });
  }, [markOpened, project?.projectId]);

  const filteredThreads = useMemo(() => {
    const query = search.trim().toLowerCase();
    return (threads ?? []).filter((thread) => threadMatches(thread, threadFilter, query));
  }, [search, threadFilter, threads]);

  if (project === undefined || threads === undefined) return <LoadingState label="Opening project…" />;
  if (!project) {
    return <EmptyState icon={GitBranch} title="Project not found" body="This workspace may have been removed." />;
  }
  const branch = route.params.baseBranch ?? projectCheckedOutBranch(project) ?? "main";

  const newThread = async (initialPrompt?: string) => {
    const text = (initialPrompt ?? prompt).trim();
    setCreating(true);
    setError(null);
    try {
      const initialFiles = await uploadPendingImages();
      const threadId = await createThread({
        projectId,
        title: DEFAULT_THREAD_TITLE,
        baseBranch: branch,
        agentProvider: selectedProvider,
        agentModel: selectedModel,
        agentReasoningEffort: reasoningEffort,
        demoEnabled: Boolean(userSettings?.demoRecordingExperimentEnabled && demoEnabled),
      });
      navigation.navigate("Thread", {
        projectId,
        threadId,
        title: DEFAULT_THREAD_TITLE,
        ...(text ? { initialPrompt: text } : {}),
        ...(initialFiles.length > 0 ? { initialFiles } : {}),
      });
      setPrompt("");
      setPendingImages([]);
    } catch (nextError) {
      setError(errorMessage(nextError, "Could not create a thread."));
    } finally {
      setCreating(false);
    }
  };

  const confirmRemoveThread = (threadId: string, title: string) => {
    Alert.alert(
      `Delete “${title}”?`,
      "The conversation and its own machine, if it has one, will be removed.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => void removeThread({ projectId, threadId }).then(() => {
            void appRuntime.runPromise(ThreadStorage.use((storage) => storage.clear(threadId))).catch(() => undefined);
          }, (cause: unknown) => {
            setError(errorMessage(cause, "Could not delete the conversation."));
          }),
        },
      ],
    );
  };

  const confirmRemoveProject = () => Alert.alert(
    `Delete ${project.repoFullName}?`,
    "The Boat sandbox, conversations, and project record will be removed.",
    [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => void removeProject({ projectId })
          .then(() => navigation.popToTop())
          .catch((cause) => {
            setError(errorMessage(cause, "Could not delete the project."));
          }),
      },
    ],
  );

  const openThread = (threadId: string, title: string) => navigation.navigate("Thread", {
    projectId,
    threadId,
    title,
  });

  const toggleThreadArchive = (target: ThreadMenuTarget) => {
    void setSettlement({
      threadId: target.threadId,
      settled: !target.archived,
    }).catch((cause) => {
      setError(errorMessage(cause, "Could not update the conversation."));
    });
  };

  const deleteThreadAfterInteractions = (target: ThreadMenuTarget) => {
    InteractionManager.runAfterInteractions(() => {
      confirmRemoveThread(target.threadId, target.title);
    });
  };

  return (
    <SafeAreaView edges={["bottom"]} style={[styles.screen, { backgroundColor: theme.screen }]}>
      <ScrollView
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={styles.content}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
      >
        {error ? <ErrorNotice message={error} /> : null}

        <View style={styles.promptSection}>
          <Text style={[styles.promptTitle, { color: theme.ink }]}>What do you want to work on?</Text>
          <View style={styles.promptMeta}>
            <GitBranch color={theme.faint} size={12} />
            <Text numberOfLines={1} style={[styles.promptMetaText, { color: theme.muted }]}>
              {project.repoFullName}
            </Text>
          </View>

          <PromptComposer
            autoFocus={Boolean(route.params.focusComposer)}
            creating={creating}
            hasReasoningOptions={reasoningOptions.length > 0}
            modelConnected={modelConnected}
            modelIssue={modelIssue}
            modelLabel={modelLabel}
            onAddImage={() => void chooseImages()}
            onChangePrompt={setPrompt}
            onPressModel={setModelMenuAnchor}
            onPressReasoning={setReasoningMenuAnchor}
            onSend={() => void newThread()}
            pendingImages={pendingImages}
            prompt={prompt}
            provider={selectedProvider}
            reasoningEffort={reasoningEffort}
            renderPromptImage={renderPromptImage}
            repoName={project.repoName}
          />

          <TaskOptions
            branch={branch}
            demoEnabled={demoEnabled}
            onPressBranch={() => navigation.navigate("Branches", {
              projectId,
              owner: project.repoOwner,
              repo: project.repoName,
              currentBranch: branch,
            })}
            onToggleDemo={() => setDemoEnabled(!demoEnabled)}
            showDemo={Boolean(userSettings?.demoRecordingExperimentEnabled)}
          />

          <QuickActions
            creating={creating}
            onAction={(action) => {
              setPrompt(action);
              void newThread(action);
            }}
            promptReady={modelConnected === true}
          />
        </View>

        <Pressable
          onPress={() => navigation.navigate("PullRequests", { projectId, title: project.repoName })}
          style={({ pressed }) => [
            styles.pullRow,
            { backgroundColor: pressed ? theme.surfaceSoft : theme.surface, borderColor: theme.line },
          ]}
        >
          <GitPullRequest color={theme.accentOn} size={19} />
          <Text style={[styles.pullText, { color: theme.ink }]}>GitHub pull requests</Text>
          <ChevronRight color={theme.faint} size={18} />
        </Pressable>

        <View style={styles.threadHeading}>
          <Text style={[styles.sectionTitle, { color: theme.ink }]}>Conversations</Text>
          <Text style={[styles.count, { color: theme.faint }]}>{String(filteredThreads.length).padStart(2, "0")}</Text>
        </View>

        {threads.length > 0 ? (
          <ThreadFilters
            onChangeSearch={setSearch}
            onChangeFilter={setThreadFilter}
            search={search}
            threadFilter={threadFilter}
          />
        ) : null}

        <ThreadList
          branch={branch}
          filteredThreads={filteredThreads}
          onLongPressThread={confirmRemoveThread}
          onOpenMenu={setThreadMenuTarget}
          onOpenThread={openThread}
          threadCount={threads.length}
        />
        <SecondaryButton
          destructive
          icon={Trash2}
          label="Delete project"
          onPress={confirmRemoveProject}
        />
      </ScrollView>
      <ThreadMenuModal
        onClose={() => setThreadMenuTarget(null)}
        onDelete={deleteThreadAfterInteractions}
        onOpen={(target) => openThread(target.threadId, target.title)}
        onToggleArchive={toggleThreadArchive}
        target={threadMenuTarget}
      />
      <ModelMenu
        anchor={modelMenuAnchor}
        models={modelOptions}
        onClose={() => setModelMenuAnchor(null)}
        onSelectModel={setSelectedModelChoice}
        selectedModel={selectedModelKey}
        visible={modelMenuAnchor !== null}
      />
      <ReasoningMenu
        anchor={reasoningMenuAnchor}
        defaultEffort={defaultReasoningEffort}
        efforts={reasoningOptions}
        onClose={() => setReasoningMenuAnchor(null)}
        onSelectEffort={setReasoningEffort}
        selectedEffort={reasoningEffort}
        visible={reasoningMenuAnchor !== null}
      />
    </SafeAreaView>
  );
}

function PromptComposer({
  autoFocus,
  creating,
  hasReasoningOptions,
  modelConnected,
  modelIssue,
  modelLabel,
  onAddImage,
  onChangePrompt,
  onPressModel,
  onPressReasoning,
  onSend,
  pendingImages,
  prompt,
  provider,
  reasoningEffort,
  renderPromptImage,
  repoName,
}: {
  autoFocus: boolean;
  creating: boolean;
  hasReasoningOptions: boolean;
  modelConnected: boolean | undefined;
  modelIssue: AgentModelChoice["issue"];
  modelLabel: string;
  onAddImage: () => void;
  onChangePrompt: (prompt: string) => void;
  onPressModel: (anchor: MenuAnchor) => void;
  onPressReasoning: (anchor: MenuAnchor) => void;
  onSend: () => void;
  pendingImages: PendingImage[];
  prompt: string;
  provider: AgentModelChoice["provider"];
  reasoningEffort: AgentModelChoice["reasoningEffort"];
  renderPromptImage: ({ item }: { item: PendingImage }) => ReactElement;
  repoName: string;
}) {
  const promptReady = modelConnected === true;
  const hasImages = pendingImages.length > 0;
  return (
    <View style={styles.promptBox}>
      <Composer
        alwaysExpanded
        attachments={hasImages ? (
          <FlatList
            horizontal
            data={pendingImages}
            keyExtractor={(image) => image.id}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.promptImages}
            style={styles.promptImageList}
            renderItem={renderPromptImage}
          />
        ) : null}
        autoFocus={autoFocus}
        canSend={promptReady && !creating && (Boolean(prompt.trim()) || hasImages)}
        editable={promptReady && !creating}
        hasAttachments={hasImages}
        modelLabel={modelLabel}
        onAddImage={onAddImage}
        onChangeText={onChangePrompt}
        onPressModel={onPressModel}
        onPressReasoning={hasReasoningOptions ? onPressReasoning : undefined}
        onSend={onSend}
        placeholder={promptPlaceholderFor(modelIssue, repoName)}
        provider={provider}
        reasoningLabel={reasoningEffort ? formatReasoningEffort(reasoningEffort) : "Default"}
        sending={creating}
        value={prompt}
      />
    </View>
  );
}

function TaskOptions({
  branch,
  demoEnabled,
  onPressBranch,
  onToggleDemo,
  showDemo,
}: {
  branch: string;
  demoEnabled: boolean;
  onPressBranch: () => void;
  onToggleDemo: () => void;
  showDemo: boolean;
}) {
  const theme = useAppTheme();
  return (
    <View style={styles.taskOptions}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Choose base branch. Current base branch ${branch}`}
        onPress={onPressBranch}
        style={({ pressed }) => [styles.taskOption, { opacity: pressed ? 0.55 : 1 }]}
      >
        <GitBranch color={theme.faint} size={13} />
        <Text numberOfLines={1} style={[styles.taskOptionText, { color: theme.muted }]}>{branch}</Text>
        <ChevronDown color={theme.faint} size={12} />
      </Pressable>
      {showDemo ? (
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: demoEnabled }}
          onPress={onToggleDemo}
          style={({ pressed }) => [styles.taskOption, { opacity: pressed ? 0.55 : 1 }]}
        >
          <Video color={demoEnabled ? theme.accentOn : theme.faint} size={13} />
          <Text style={[styles.taskOptionText, { color: demoEnabled ? theme.ink : theme.muted }]}>
            Demo
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function QuickActions({
  creating,
  onAction,
  promptReady,
}: {
  creating: boolean;
  onAction: (action: string) => void;
  promptReady: boolean;
}) {
  const theme = useAppTheme();
  return (
    <View style={styles.quickActions}>
      {QUICK_ACTIONS.map((action) => (
        <Pressable
          key={action}
          disabled={!promptReady || creating}
          onPress={() => onAction(action)}
          style={[styles.quickAction, { borderColor: theme.line, opacity: promptReady ? 1 : 0.45 }]}
        >
          <Text style={[styles.quickActionText, { color: theme.muted }]}>{action}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function ThreadFilters({
  onChangeFilter,
  onChangeSearch,
  search,
  threadFilter,
}: {
  onChangeFilter: (filter: ThreadFilter) => void;
  onChangeSearch: (search: string) => void;
  search: string;
  threadFilter: ThreadFilter;
}) {
  const theme = useAppTheme();
  return (
    <>
      <View style={[styles.threadSearch, { backgroundColor: theme.surfaceSoft, borderColor: theme.line }]}>
        <Search color={theme.faint} size={15} />
        <TextInput
          autoCapitalize="none"
          autoCorrect={false}
          value={search}
          onChangeText={onChangeSearch}
          placeholder="Search conversations"
          placeholderTextColor={theme.faint}
          style={[styles.threadSearchInput, { color: theme.ink }]}
        />
      </View>
      <View style={[styles.filters, { backgroundColor: theme.surfaceSoft }]}>
        {(["active", "archived", "all"] as const).map((filter) => {
          const selected = threadFilter === filter;
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected }}
              key={filter}
              onPress={() => onChangeFilter(filter)}
              style={[
                styles.filter,
                selected && { backgroundColor: theme.surface, borderColor: theme.line },
              ]}
            >
              <Text style={[styles.filterText, { color: selected ? theme.ink : theme.muted }]}>
                {filter[0]?.toUpperCase()}{filter.slice(1)}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </>
  );
}

function ThreadList({
  branch,
  filteredThreads,
  onLongPressThread,
  onOpenMenu,
  onOpenThread,
  threadCount,
}: {
  branch: string;
  filteredThreads: ProjectThread[];
  onLongPressThread: (threadId: string, title: string) => void;
  onOpenMenu: (target: ThreadMenuTarget) => void;
  onOpenThread: (threadId: string, title: string) => void;
  threadCount: number;
}) {
  const theme = useAppTheme();
  if (threadCount === 0) {
    return (
      <View style={styles.emptyWrap}>
        <EmptyState
          icon={MessageSquare}
          title="No conversations yet"
          body="Describe a change in the box above and AutoPR will prepare a branch, run the agent, and collect the diff."
        />
      </View>
    );
  }
  if (filteredThreads.length === 0) {
    return (
      <View style={styles.filteredEmpty}>
        <Text style={[styles.filteredEmptyTitle, { color: theme.ink }]}>No matching conversations</Text>
        <Text style={[styles.filteredEmptyBody, { color: theme.muted }]}>
          Try another search or change the filter.
        </Text>
      </View>
    );
  }
  return (
    <View style={[styles.threadList, { borderColor: theme.line, backgroundColor: theme.surface }]}>
      {filteredThreads.map((thread, index) => (
        <ThreadRow
          key={thread.threadId}
          branch={branch}
          index={index}
          onLongPress={onLongPressThread}
          onOpenMenu={onOpenMenu}
          onOpen={onOpenThread}
          thread={thread}
        />
      ))}
    </View>
  );
}

function ThreadRow({
  branch,
  index,
  onLongPress,
  onOpenMenu,
  onOpen,
  thread,
}: {
  branch: string;
  index: number;
  onLongPress: (threadId: string, title: string) => void;
  onOpenMenu: (target: ThreadMenuTarget) => void;
  onOpen: (threadId: string, title: string) => void;
  thread: ProjectThread;
}) {
  const theme = useAppTheme();
  return (
    <Pressable
      onPress={() => onOpen(thread.threadId, thread.title)}
      onLongPress={() => onLongPress(thread.threadId, thread.title)}
      style={({ pressed }) => [
        styles.threadRow,
        index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line },
        { backgroundColor: pressed ? theme.surfaceSoft : theme.surface },
      ]}
    >
      <View style={styles.threadCopy}>
        <View style={styles.threadTitleLine}>
          {thread.isLive ? <View style={[styles.liveDot, { backgroundColor: theme.success }]} /> : null}
          <Text numberOfLines={1} style={[styles.threadTitle, { color: theme.ink }]}>{thread.title}</Text>
          {isThreadSettled(thread) ? <Archive color={theme.faint} size={13} /> : null}
        </View>
        <Text numberOfLines={1} style={[styles.threadMeta, { color: theme.muted }]}>
          {thread.featureBranch ?? thread.baseBranch ?? branch} · {formatRelativeTime(thread.updatedAt, { suffix: true })}
        </Text>
      </View>
      {thread.pullRequestNumber ? (
        <PullRequestPill autopilot={thread.autopilot} number={thread.pullRequestNumber} />
      ) : thread.isLive ? (
        <StatusPill label="Agent working" tone="success" />
      ) : null}
      <Pressable
        accessibilityLabel={`Conversation actions for ${thread.title}`}
        onPress={(event) => {
          event.stopPropagation();
          onOpenMenu({
            threadId: thread.threadId,
            title: thread.title,
            archived: isThreadSettled(thread),
          });
        }}
        style={styles.threadMenu}
      >
        <MoreHorizontal color={theme.faint} size={18} />
      </Pressable>
    </Pressable>
  );
}

function ThreadMenuModal({
  onClose,
  onDelete,
  onOpen,
  onToggleArchive,
  target,
}: {
  onClose: () => void;
  onDelete: (target: ThreadMenuTarget) => void;
  onOpen: (target: ThreadMenuTarget) => void;
  onToggleArchive: (target: ThreadMenuTarget) => void;
  target: ThreadMenuTarget | null;
}) {
  const theme = useAppTheme();
  const closeThen = (action: (target: ThreadMenuTarget) => void) => () => {
    if (!target) return;
    onClose();
    action(target);
  };
  return (
    <Modal
      animationType="slide"
      onRequestClose={onClose}
      transparent
      visible={Boolean(target)}
    >
      <View style={styles.modalBackdrop}>
        <Pressable
          accessibilityLabel="Close conversation actions"
          onPress={onClose}
          style={StyleSheet.absoluteFill}
        />
        <View style={[styles.threadMenuCard, { backgroundColor: theme.surfaceRaised, borderColor: theme.line }]}>
          <View style={styles.threadMenuHeading}>
            <Text numberOfLines={1} style={[styles.threadMenuTitle, { color: theme.ink }]}>
              {target?.title}
            </Text>
            <Text style={[styles.threadMenuBody, { color: theme.muted }]}>
              Manage this conversation.
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={closeThen(onOpen)}
            style={({ pressed }) => [
              styles.threadMenuAction,
              { backgroundColor: pressed ? theme.surfaceSoft : theme.surface, borderColor: theme.line },
            ]}
          >
            <MessageSquare color={theme.ink} size={18} />
            <Text style={[styles.threadMenuActionText, { color: theme.ink }]}>Open conversation</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={closeThen(onToggleArchive)}
            style={({ pressed }) => [
              styles.threadMenuAction,
              { backgroundColor: pressed ? theme.surfaceSoft : theme.surface, borderColor: theme.line },
            ]}
          >
            <Archive color={theme.ink} size={18} />
            <Text style={[styles.threadMenuActionText, { color: theme.ink }]}>
              {target?.archived ? "Restore conversation" : "Archive conversation"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={closeThen(onDelete)}
            style={({ pressed }) => [
              styles.threadMenuAction,
              { backgroundColor: pressed ? theme.dangerSoft : theme.surface, borderColor: theme.line },
            ]}
          >
            <Trash2 color={theme.danger} size={18} />
            <Text style={[styles.threadMenuActionText, { color: theme.danger }]}>Delete conversation</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={onClose}
            style={[styles.threadMenuCancel, { backgroundColor: theme.surfaceSoft }]}
          >
            <Text style={[styles.threadMenuCancelText, { color: theme.muted }]}>Cancel</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, paddingBottom: 36, gap: 14 },
  promptSection: { alignItems: "center", paddingTop: 26, paddingBottom: 22 },
  promptTitle: { fontFamily: "DMSans_700Bold", fontSize: 25, letterSpacing: -0.8, textAlign: "center" },
  promptMeta: {
    maxWidth: "100%",
    marginTop: 10,
    marginBottom: 20,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  promptMetaText: { flexShrink: 1, fontFamily: "DMSans_500Medium", fontSize: 11 },
  promptBox: { width: "100%" },
  promptImageList: { flexGrow: 0 },
  promptImages: { gap: 8, paddingRight: 3, paddingBottom: 11 },
  promptImage: { width: 62, height: 62, borderRadius: 10 },
  removeImage: { position: "absolute", right: -5, top: -5, width: 21, height: 21, borderRadius: 999, alignItems: "center", justifyContent: "center" },
  taskOptions: {
    width: "100%",
    marginTop: 10,
    paddingHorizontal: 4,
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 4,
  },
  taskOption: {
    maxWidth: "100%",
    minHeight: 30,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  taskOptionText: { flexShrink: 1, fontFamily: "DMSans_500Medium", fontSize: 11 },
  quickActions: { marginTop: 18, flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8 },
  quickAction: {
    minHeight: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 13,
    alignItems: "center",
    justifyContent: "center",
  },
  quickActionText: { fontFamily: "DMSans_500Medium", fontSize: 11 },
  pullRow: {
    minHeight: 54,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 15,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  pullText: { flex: 1, fontFamily: "DMSans_500Medium", fontSize: 13 },
  threadHeading: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "baseline",
    marginTop: 10,
    paddingHorizontal: 2,
  },
  sectionTitle: { fontFamily: "DMSans_700Bold", fontSize: 18, letterSpacing: -0.4 },
  count: { fontFamily: "DMSans_500Medium", fontSize: 11 },
  threadSearch: { height: 42, borderRadius: 8, borderWidth: 1, paddingHorizontal: 11, flexDirection: "row", alignItems: "center", gap: 8 },
  threadSearchInput: { flex: 1, fontFamily: "DMSans_400Regular", fontSize: 12 },
  filters: { borderRadius: 8, padding: 3, flexDirection: "row", gap: 3 },
  filter: { flex: 1, minHeight: 33, borderRadius: 6, borderWidth: 1, borderColor: "transparent", alignItems: "center", justifyContent: "center" },
  filterText: { fontFamily: "DMSans_500Medium", fontSize: 10 },
  emptyWrap: { minHeight: 330 },
  filteredEmpty: { minHeight: 160, alignItems: "center", justifyContent: "center", padding: 24 },
  filteredEmptyTitle: { fontFamily: "DMSans_500Medium", fontSize: 14 },
  filteredEmptyBody: { fontFamily: "DMSans_400Regular", fontSize: 12, marginTop: 6 },
  threadList: { borderRadius: 10, borderWidth: 1, overflow: "hidden" },
  threadRow: { minHeight: 76, padding: 13, flexDirection: "row", alignItems: "center", gap: 9 },
  threadCopy: { flex: 1, minWidth: 0 },
  threadTitleLine: { flexDirection: "row", alignItems: "center", gap: 7 },
  threadTitle: { flexShrink: 1, fontFamily: "DMSans_500Medium", fontSize: 14 },
  threadMeta: { fontFamily: "DMSans_400Regular", fontSize: 11, marginTop: 7 },
  threadMenu: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  liveDot: { width: 7, height: 7, borderRadius: 999 },
  modalBackdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.38)", padding: 14 },
  threadMenuCard: { borderWidth: 1, borderRadius: 18, padding: 12, gap: 8, marginBottom: 6 },
  threadMenuHeading: { paddingHorizontal: 4, paddingTop: 3, paddingBottom: 6 },
  threadMenuTitle: { fontFamily: "DMSans_700Bold", fontSize: 15 },
  threadMenuBody: { fontFamily: "DMSans_400Regular", fontSize: 11, marginTop: 4 },
  threadMenuAction: { minHeight: 52, borderWidth: 1, borderRadius: 12, paddingHorizontal: 13, flexDirection: "row", alignItems: "center", gap: 11 },
  threadMenuActionText: { flex: 1, fontFamily: "DMSans_500Medium", fontSize: 12 },
  threadMenuCancel: { minHeight: 44, borderRadius: 12, alignItems: "center", justifyContent: "center", marginTop: 2 },
  threadMenuCancelText: { fontFamily: "DMSans_500Medium", fontSize: 12 },
});
