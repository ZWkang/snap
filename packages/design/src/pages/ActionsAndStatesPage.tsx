import {
  CheckIcon,
  CopyIcon,
  GitBranchIcon,
  PlayIcon,
  PlusIcon,
  SettingsIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Kbd, KbdGroup } from "../components/ui/kbd";
import { Spinner } from "../components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { Toggle } from "../components/ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group";
import { type PreviewState, StateMatrix, previewState } from "../workbench/DesignHelpers";

const BUTTON_VARIANTS = [
  "default",
  "secondary",
  "outline",
  "ghost",
  "destructive",
  "link",
] as const;
const BUTTON_STATES: readonly PreviewState[] = [
  "default",
  "hover",
  "focus",
  "active",
  "disabled",
  "loading",
];

const BUTTON_SIZES = ["xs", "sm", "default", "lg"] as const;

export function ActionsAndStatesPage() {
  const [viewMode, setViewMode] = useState<string[]>(["list"]);
  const [pinned, setPinned] = useState(true);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h2 className="text-2xl font-medium tracking-tight">Actions &amp; Primitives</h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Pinned interaction states (default, hover, focus, active, disabled, loading) rendered side
          by side for direct visual review, plus size ladders, badges, toggles, keycaps, and tabs.
        </p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle>Button · Variant × State Matrix</CardTitle>
          <CardDescription>
            Primary uses high-contrast ink (off-white on dark); active press scales to 0.98 in 140ms
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          <StateMatrix
            rows={BUTTON_VARIANTS}
            states={BUTTON_STATES}
            render={(variant, state) => {
              if (state === "loading") {
                return (
                  <Button variant={variant} disabled>
                    <Spinner data-icon="inline-start" />
                    Running
                  </Button>
                );
              }
              return (
                <Button variant={variant} {...previewState(state)}>
                  Run check
                </Button>
              );
            }}
          />

          <div className="grid gap-4 border-t pt-4 md:grid-cols-2">
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">Size ladder</span>
              <div className="flex flex-wrap items-center gap-2">
                {BUTTON_SIZES.map((size) => (
                  <Button key={size} size={size} variant="outline">
                    Size {size}
                  </Button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">Icon placements</span>
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => toast.success("Started agent run")}>
                  <PlayIcon data-icon="inline-start" />
                  Start run
                </Button>
                <Button variant="secondary" onClick={() => toast("Copied check output")}>
                  Copy output
                  <CopyIcon data-icon="inline-end" />
                </Button>
                <Button variant="outline" size="icon" aria-label="Workspace settings">
                  <SettingsIcon />
                </Button>
                <Button variant="ghost" size="icon-sm" aria-label="New task">
                  <PlusIcon />
                </Button>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Badge &amp; Status</CardTitle>
            <CardDescription>
              4px crisp radius, semantic soft fills, tabular figures
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="default">Default</Badge>
              <Badge variant="secondary">Secondary</Badge>
              <Badge variant="outline">Idle</Badge>
              <Badge variant="signal" className="font-mono tabular-nums">
                Running 01:42
              </Badge>
              <Badge variant="positive">
                <CheckIcon data-icon="inline-start" />
                Passed
              </Badge>
              <Badge variant="warning">Needs review</Badge>
              <Badge variant="destructive">Failed</Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              Reserve the signal badge for active execution; never stack more than two badges on a
              single list row.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Toggle, ToggleGroup &amp; Kbd</CardTitle>
            <CardDescription>
              Mutually exclusive view selectors and shortcut keycaps
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <ToggleGroup
                variant="outline"
                spacing={0}
                value={viewMode}
                onValueChange={(next) => {
                  if (next.length > 0) setViewMode(next);
                }}
                aria-label="Workspace view"
              >
                <ToggleGroupItem value="list">List</ToggleGroupItem>
                <ToggleGroupItem value="canvas">Canvas</ToggleGroupItem>
                <ToggleGroupItem value="logs">Logs</ToggleGroupItem>
              </ToggleGroup>

              <Toggle
                variant="outline"
                pressed={pinned}
                onPressedChange={setPinned}
                aria-label="Pin terminal"
              >
                <TerminalIcon />
                {pinned ? "Pinned" : "Unpinned"}
              </Toggle>
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                Command palette
                <KbdGroup>
                  <Kbd>⌘</Kbd>
                  <Kbd>K</Kbd>
                </KbdGroup>
              </span>
              <span className="flex items-center gap-1.5">
                Run task
                <KbdGroup>
                  <Kbd>⌘</Kbd>
                  <Kbd>⏎</Kbd>
                </KbdGroup>
              </span>
              <span className="flex items-center gap-1.5">
                Switch branch
                <KbdGroup>
                  <Kbd>⇧</Kbd>
                  <Kbd>⌘</Kbd>
                  <Kbd>B</Kbd>
                </KbdGroup>
              </span>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Tabs</CardTitle>
          <CardDescription>
            Segmented surface style for panels; underline style for page navigation
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-6 md:grid-cols-2">
          <Tabs defaultValue="runs">
            <TabsList>
              <TabsTrigger value="runs">Runs</TabsTrigger>
              <TabsTrigger value="diff">Diff</TabsTrigger>
              <TabsTrigger value="checks">Checks</TabsTrigger>
            </TabsList>
            <TabsContent value="runs" className="pt-3 text-xs text-muted-foreground">
              3 active agent sessions in workspace <code className="font-mono">snap</code>.
            </TabsContent>
            <TabsContent value="diff" className="pt-3 text-xs text-muted-foreground">
              4 files changed across <code className="font-mono">packages/design</code>.
            </TabsContent>
            <TabsContent value="checks" className="pt-3 text-xs text-muted-foreground">
              Format, lint, typecheck, and unit tests passed in 1.2s.
            </TabsContent>
          </Tabs>

          <Tabs defaultValue="main">
            <TabsList variant="line">
              <TabsTrigger value="main">
                <GitBranchIcon />
                Main branch
              </TabsTrigger>
              <TabsTrigger value="worktrees">Worktrees</TabsTrigger>
            </TabsList>
            <TabsContent value="main" className="pt-3 text-xs text-muted-foreground">
              Clean working tree ready for isolated branch execution.
            </TabsContent>
            <TabsContent value="worktrees" className="pt-3 text-xs text-muted-foreground">
              2 isolated worktrees active for parallel review.
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
    </div>
  );
}
