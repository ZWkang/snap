import { MotionProvider, PermissionCompanionCard } from "@snap/design";
import { useCallback, useEffect, useState } from "react";
import type { PermissionGuideState } from "../../../shared/ipc";
import { useAppTheme } from "../lib/use-app-theme";

const FALLBACK_STATE: PermissionGuideState = {
  phase: "intro",
  dockSide: "center",
  permissions: {
    screen: "not-determined",
    platform: "darwin",
    nativeOcrAvailable: true,
    appName: "snap",
    appBundlePath: "/Applications/snap.app",
    isPackaged: true,
  },
};

export function GuideApp() {
  useAppTheme();
  const [guideState, setGuideState] = useState<PermissionGuideState>(FALLBACK_STATE);

  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    void desktop.guide.getState().then((initial) => {
      setGuideState(initial);
    });

    return desktop.guide.onStateChanged((next) => {
      setGuideState(next);
    });
  }, []);

  const handleStartFlow = useCallback(async () => {
    if (!window.desktop) {
      setGuideState((prev) => ({ ...prev, phase: "companion", dockSide: "right" }));
      return;
    }
    const next = await window.desktop.guide.startFlow();
    setGuideState(next);
  }, []);

  const handleReopenSettings = useCallback(async () => {
    if (!window.desktop) return;
    const next = await window.desktop.guide.reopenSettings();
    setGuideState(next);
  }, []);

  const handleStartAppDrag = useCallback(() => {
    window.desktop?.capture.startAppDrag();
  }, []);

  const handleRevealAppInFinder = useCallback(async () => {
    await window.desktop?.capture.revealAppInFinder();
  }, []);

  const handleCopyAppPath = useCallback(async () => {
    const path = guideState.permissions.appBundlePath;
    if (!path) return;
    if (window.desktop) {
      await window.desktop.clipboard.writeText(path);
    } else if (navigator.clipboard) {
      await navigator.clipboard.writeText(path);
    }
  }, [guideState.permissions.appBundlePath]);

  const handleRelaunch = useCallback(async () => {
    await window.desktop?.capture.relaunchForPermission();
  }, []);

  const handleSkipToStudio = useCallback(async () => {
    await window.desktop?.guide.skipToStudio();
  }, []);

  const handleCompleteToCapture = useCallback(async () => {
    await window.desktop?.guide.completeToCapture();
  }, []);

  const handleClose = useCallback(async () => {
    await window.desktop?.guide.skipToStudio();
  }, []);

  return (
    <MotionProvider>
      <div className="h-screen w-screen bg-transparent p-1.5">
        <PermissionCompanionCard
          phase={guideState.phase}
          dockSide={guideState.dockSide}
          appName={guideState.permissions.appName}
          appBundlePath={guideState.permissions.appBundlePath}
          isPackaged={guideState.permissions.isPackaged}
          windowDragRegion
          onStartFlow={handleStartFlow}
          onReopenSettings={handleReopenSettings}
          onStartAppDrag={window.desktop ? handleStartAppDrag : undefined}
          onRevealAppInFinder={handleRevealAppInFinder}
          onCopyAppPath={handleCopyAppPath}
          onRelaunch={handleRelaunch}
          onSkipToStudio={handleSkipToStudio}
          onCompleteToCapture={handleCompleteToCapture}
          onClose={handleClose}
        />
      </div>
    </MotionProvider>
  );
}
