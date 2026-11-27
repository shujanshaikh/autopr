import { Effect, Option } from "effect";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useColorScheme } from "react-native";

import { useAppRuntime } from "../runtime";
import { Preferences } from "../storage/Preferences";
import {
  darkTheme,
  lightTheme,
  type AppTheme,
  type ThemePreference,
} from "../theme";

type ThemeContextValue = {
  theme: AppTheme;
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => Promise<void>;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function AppThemeProvider({ children }: { children: ReactNode }) {
  const runtime = useAppRuntime();
  const deviceMode = useColorScheme() === "dark" ? "dark" : "light";
  const [preference, setPreferenceState] = useState<ThemePreference>("system");

  useEffect(() => {
    const fiber = runtime.runFork(Preferences.use((preferences) => preferences.themePreference).pipe(
      Effect.flatMap(Option.match({
        onNone: () => Effect.void,
        onSome: (stored) => Effect.sync(() => setPreferenceState(stored)),
      })),
      Effect.ignore,
    ));
    return () => fiber.interruptUnsafe();
  }, [runtime]);

  const setPreference = useCallback(async (next: ThemePreference) => {
    setPreferenceState(next);
    await runtime.runPromise(Preferences.use((preferences) => preferences.setThemePreference(next)));
  }, [runtime]);

  const mode = preference === "system" ? deviceMode : preference;
  const value = useMemo<ThemeContextValue>(() => ({
    theme: mode === "dark" ? darkTheme : lightTheme,
    preference,
    setPreference,
  }), [mode, preference, setPreference]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useThemeContext() {
  const context = useContext(ThemeContext);
  if (!context) throw new Error("useThemeContext must be used inside AppThemeProvider.");
  return context;
}
