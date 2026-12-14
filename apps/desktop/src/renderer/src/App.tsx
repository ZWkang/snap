import { WORKSPACE_NAME } from "@snap/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  MotionProvider,
  ThemeSwitcher,
  useTheme,
} from "@snap/design";
import { CameraIcon, CheckIcon } from "lucide-react";
import { useState } from "react";

export function App() {
  const { preference, setPreference } = useTheme("system");
  const [pingResult, setPingResult] = useState<string | null>(null);
  const versions = window.desktop?.versions;

  async function handlePing() {
    if (!window.desktop) {
      setPingResult("Preload bridge unavailable in browser preview");
      return;
    }
    const response = await window.desktop.ping();
    setPingResult(response);
  }

  return (
    <MotionProvider>
      <div className="flex min-h-screen flex-col items-center justify-center bg-background p-6 text-foreground">
        <Card className="w-full max-w-md">
          <CardHeader className="flex flex-row items-start justify-between gap-4">
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <CameraIcon className="size-4 text-muted-foreground" />
                <CardTitle className="text-base font-medium">{WORKSPACE_NAME}</CardTitle>
                <Badge variant="secondary">Desktop</Badge>
              </div>
              <CardDescription>
                Monorepo workspace ready for screenshot capture and annotation features.
              </CardDescription>
            </div>
            <ThemeSwitcher value={preference} onValueChange={setPreference} />
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {versions ? (
              <div className="flex flex-wrap gap-2 font-mono text-xs tabular-nums text-muted-foreground">
                <span>Electron {versions.electron}</span>
                <span>·</span>
                <span>Chrome {versions.chrome}</span>
                <span>·</span>
                <span>Node {versions.node}</span>
              </div>
            ) : null}

            <div className="flex items-center gap-3">
              <Button size="sm" onClick={() => void handlePing()}>
                Verify IPC
              </Button>
              {pingResult ? (
                <span className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
                  <CheckIcon className="size-3.5 text-positive" />
                  {pingResult}
                </span>
              ) : null}
            </div>
          </CardContent>
        </Card>
      </div>
    </MotionProvider>
  );
}
