import AsyncStorage from "@react-native-async-storage/async-storage";

import { initialSubmitKey } from "./threadStorage";

/**
 * Claims the one-time initial prompt handoff and invokes the callback only
 * while its owning screen is still mounted.
 */
export function consumeInitialThreadSubmit(threadId: string, onConsume: () => void) {
  let active = true;
  void AsyncStorage.getItem(initialSubmitKey(threadId))
    .then(async (submitted) => {
      if (!active || submitted === "submitted") return false;
      await AsyncStorage.setItem(initialSubmitKey(threadId), "submitted");
      return true;
    })
    .catch(() => {
      // A storage failure should not strand a freshly-created thread without
      // submitting the prompt that created it.
      return true;
    })
    .then((shouldSubmit) => {
      if (active && shouldSubmit) onConsume();
    })
    .catch(() => undefined);
  return () => {
    active = false;
  };
}
