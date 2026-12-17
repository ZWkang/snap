import { useTheme } from "@snap/design";
import { useEffect } from "react";

/**
 * Wraps `@snap/design`'s `useTheme` and subscribes to main-process `settings:changed`
 * so all Electron windows (Studio, Settings, Overlay, Preview, Pins, Guide, HUD)
 * stay theme-synchronized even across separate `file://` BrowserWindows.
 */
export function useAppTheme() {
  const theme = useTheme("system");
  const { setPreference } = theme;

  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;
    let cancelled = false;

    void desktop.settings
      .getState()
      .then((snap) => {
        if (!cancelled && snap) {
          setPreference(snap.preferences.theme);
        }
      })
      .catch(() => undefined);

    const unsub = desktop.settings.onChanged((snap) => {
      setPreference(snap.preferences.theme);
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [setPreference]);

  return theme;
}
