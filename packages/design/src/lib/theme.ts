import { useCallback, useEffect, useLayoutEffect, useState } from "react";

export type ThemePreference = "light" | "dark" | "system";

const THEME_STORAGE_KEY = "snap.theme.preference";
const preferenceListeners = new Set<(next: ThemePreference) => void>();

function isThemePreference(value: string | null): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
}

function readStoredPreference(fallback: ThemePreference): ThemePreference {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(stored) ? stored : fallback;
  } catch {
    return fallback;
  }
}

function resolveTheme(preference: ThemePreference): "light" | "dark" {
  if (preference !== "system") return preference;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function useTheme(initial: ThemePreference = "system") {
  const [preference, setPreferenceState] = useState<ThemePreference>(() =>
    readStoredPreference(initial),
  );
  const [resolved, setResolved] = useState<"light" | "dark">(() =>
    resolveTheme(readStoredPreference(initial)),
  );

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Restricted storage contexts still update in-memory theme state.
    }
    for (const listener of preferenceListeners) {
      listener(next);
    }
  }, []);

  useLayoutEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const next = resolveTheme(preference);
      setResolved(next);
      document.documentElement.classList.toggle("dark", next === "dark");
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [preference]);

  useEffect(() => {
    preferenceListeners.add(setPreferenceState);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null) {
        setPreferenceState(initial);
        return;
      }
      if (event.key === THEME_STORAGE_KEY) {
        setPreferenceState(isThemePreference(event.newValue) ? event.newValue : initial);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      preferenceListeners.delete(setPreferenceState);
      window.removeEventListener("storage", onStorage);
    };
  }, [initial]);

  return { preference, resolved, setPreference };
}
