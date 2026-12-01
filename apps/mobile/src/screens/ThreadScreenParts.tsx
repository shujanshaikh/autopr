import { api } from "@autopr/backend/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import { ArrowDown, Pencil, RefreshCw, Settings2, TerminalSquare, Video } from "lucide-react-native";
import type { RefObject } from "react";
import {
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type FlatListProps,
  type NativeScrollEvent,
} from "react-native";

import { ErrorNotice } from "../components/ui";
import { SheetCard, SheetRow } from "../components/SheetList";
import { AgentWorkingIndicator } from "../components/thread/ThreadMessage";
import { useAppTheme } from "../hooks/useAppTheme";
import type { useThreadData } from "../hooks/useThreadData";
import type { useThreadGitStatus } from "../hooks/useThreadGit";
import type { reconcileThreadMessages } from "../lib/threadStreamState";

type Thread = NonNullable<ReturnType<typeof useThreadData>["thread"]>;
type DisplayMessage = ReturnType<typeof reconcileThreadMessages>[number];
type GitOperation = FunctionReturnType<typeof api.threads.getLatestGitOperation>;

export function ThreadErrorBanner({
  hydrationError,
  sendError,
  thread,
  gitError,
}: {
  hydrationError: string | null;
  sendError: string | null;
  thread: Thread;
  gitError: ReturnType<typeof useThreadGitStatus>["error"];
}) {
  if (!(hydrationError || sendError || thread.agentRunIssue?.message || thread.workflowIssue?.message || gitError)) {
    return null;
  }
  return (
    <View style={styles.errorWrap}>
      <ErrorNotice message={
        hydrationError
          ?? sendError
          ?? thread.agentRunIssue?.message
          ?? thread.workflowIssue?.message
          ?? gitError?.message
          ?? "Something went wrong."
      } />
    </View>
  );
}

export function MessageFeed({
  listRef,
  messages,
  renderMessage,
  awayFromLatest,
  setAwayFromLatest,
  updateLatestPosition,
  awaitingAssistant,
  activeRunStartedAt,
}: {
  listRef: RefObject<FlatList | null>;
  messages: DisplayMessage[];
  renderMessage: FlatListProps<DisplayMessage>["renderItem"];
  awayFromLatest: boolean;
  setAwayFromLatest: (away: boolean) => void;
  updateLatestPosition: (nativeEvent: NativeScrollEvent) => void;
  awaitingAssistant: boolean;
  activeRunStartedAt: number | undefined;
}) {
  const theme = useAppTheme();
  if (messages.length === 0) return <View style={styles.threadEmpty} />;
  return (
    <View style={styles.feed}>
      <FlatList
        ref={listRef}
        data={messages}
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
  );
}

export function GitOperationBanner({ operation }: { operation: GitOperation | undefined }) {
  const theme = useAppTheme();
  if (operation?.status !== "running" && operation?.status !== "failed") return null;
  return (
    <View style={[
      styles.gitOperation,
      { backgroundColor: operation.status === "failed" ? theme.dangerSoft : theme.accentSoft },
    ]}>
      <View style={[
        styles.gitOperationDot,
        { backgroundColor: operation.status === "failed" ? theme.danger : theme.accent },
      ]} />
      <Text numberOfLines={2} style={[
        styles.gitOperationText,
        { color: operation.status === "failed" ? theme.danger : theme.ink },
      ]}>
        {operation.status === "failed"
          ? operation.failure?.message ?? "Git operation failed"
          : `${operation.currentPhase?.replace(/_/g, " ") ?? operation.requestedAction.replace(/_/g, " ")}…`}
      </Text>
    </View>
  );
}

export function ConversationToolsModal({
  visible,
  onClose,
  demoAvailable,
  demoEnabled,
  onRename,
  onToggleDemo,
  onOpenEnvironment,
  onOpenTerminal,
  onRefreshGit,
}: {
  visible: boolean;
  onClose: () => void;
  demoAvailable: boolean | undefined;
  demoEnabled: boolean | undefined;
  onRename: () => void;
  onToggleDemo: () => void;
  onOpenEnvironment: () => void;
  onOpenTerminal: () => void;
  onRefreshGit: () => void;
}) {
  const theme = useAppTheme();
  return (
    <Modal
      animationType="slide"
      onRequestClose={onClose}
      transparent
      visible={visible}
    >
      <View style={styles.modalBackdrop}>
        <Pressable
          accessibilityLabel="Close conversation tools"
          onPress={onClose}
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
                  onClose();
                  onRename();
                },
              },
              ...(demoAvailable ? [{
                key: "demo",
                title: demoEnabled ? "Disable demo recording" : "Enable demo recording",
                subtitle: demoEnabled
                  ? "Stop capturing a screen walkthrough of this run"
                  : "Capture a screen walkthrough while the agent works",
                icon: Video,
                onPress: () => {
                  onClose();
                  onToggleDemo();
                },
              }] : []),
              {
                key: "environment",
                title: "Environment variables",
                subtitle: "Review and rotate the values mounted in this sandbox",
                icon: Settings2,
                onPress: () => {
                  onClose();
                  onOpenEnvironment();
                },
              }, {
                key: "terminal",
                title: "Open terminal",
                subtitle: "Run commands directly against the workspace",
                icon: TerminalSquare,
                onPress: () => {
                  onClose();
                  onOpenTerminal();
                },
              },
              {
                key: "refresh",
                title: "Refresh Git status",
                subtitle: "Re-read the branch, remote, and working tree",
                icon: RefreshCw,
                onPress: () => {
                  onClose();
                  onRefreshGit();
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
            onPress={onClose}
            style={[styles.toolsCancel, { backgroundColor: theme.surfaceSoft }]}
          >
            <Text style={[styles.toolsCancelText, { color: theme.muted }]}>Cancel</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

export function RenameConversationModal({
  visible,
  title,
  onChangeTitle,
  saving,
  onSave,
  onClose,
}: {
  visible: boolean;
  title: string;
  onChangeTitle: (title: string) => void;
  saving: boolean;
  onSave: () => void;
  onClose: () => void;
}) {
  const theme = useAppTheme();
  return (
    <Modal
      animationType="fade"
      onRequestClose={onClose}
      transparent
      visible={visible}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.modalBackdrop}
      >
        <Pressable
          accessibilityLabel="Close rename conversation"
          onPress={onClose}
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
            onChangeText={onChangeTitle}
            placeholder="Conversation title"
            placeholderTextColor={theme.faint}
            returnKeyType="done"
            value={title}
            onSubmitEditing={() => {
              if (!title.trim() || saving) return;
              onSave();
            }}
            style={[styles.renameInput, { color: theme.ink, backgroundColor: theme.surface, borderColor: theme.strongLine }]}
          />
          <View style={styles.renameActions}>
            <Pressable
              onPress={onClose}
              style={[styles.renameButton, { backgroundColor: theme.surfaceSoft }]}
            >
              <Text style={[styles.renameButtonText, { color: theme.muted }]}>Cancel</Text>
            </Pressable>
            <Pressable
              disabled={!title.trim() || saving}
              onPress={onSave}
              style={[
                styles.renameButton,
                { backgroundColor: theme.accent, opacity: !title.trim() || saving ? 0.45 : 1 },
              ]}
            >
              <Text style={[styles.renameButtonText, { color: theme.accentInk }]}>
                {saving ? "Saving…" : "Save"}
              </Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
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
