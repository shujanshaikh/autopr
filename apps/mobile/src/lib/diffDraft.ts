/** AsyncStorage key for review comments ChangesScreen hands to the thread composer. */
export function diffDraftKey(threadId: string) {
  return `autopr.mobile.diff-draft:${threadId}`;
}
