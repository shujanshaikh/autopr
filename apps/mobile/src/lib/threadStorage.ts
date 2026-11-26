import AsyncStorage from "@react-native-async-storage/async-storage";

export const composerDraftKey = (threadId: string) => `autopr.mobile.composer-draft:${threadId}`;
export const viewedDiffsKey = (threadId: string) => `autopr.mobile.viewed-diffs:${threadId}`;
export const initialSubmitKey = (threadId: string) => `autopr.mobile.initial-submit:${threadId}`;

/** Forgets everything this device stored for a deleted thread. */
export async function clearThreadStorage(threadId: string) {
  await AsyncStorage.multiRemove([
    composerDraftKey(threadId),
    viewedDiffsKey(threadId),
    initialSubmitKey(threadId),
  ]);
}
