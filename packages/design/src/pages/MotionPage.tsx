import {
  ActivityIcon,
  CheckIcon,
  GitBranchIcon,
  LayersIcon,
  PlayIcon,
  RefreshCwIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { CollapsePanel } from "../components/motion/CollapsePanel";
import { CopyButton } from "../components/motion/CopyButton";
import { LiveBeacon, TextShimmer } from "../components/motion/LiveStatus";
import { NumberTicker } from "../components/motion/NumberTicker";
import { ShakeBox, StaggerItem, StaggerList } from "../components/motion/ShakeAndStagger";
import { SlidingTabs } from "../components/motion/SlidingTabs";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Input } from "../components/ui/input";
import { Switch } from "../components/ui/switch";

const TAB_ITEMS = [
  { value: "agents", label: "Agents", icon: <LayersIcon className="size-3.5" /> },
  { value: "diff", label: "Diff", icon: <GitBranchIcon className="size-3.5" /> },
  { value: "checks", label: "Checks", icon: <TerminalIcon className="size-3.5" /> },
  { value: "activity", label: "Activity", icon: <ActivityIcon className="size-3.5" /> },
] as const;

const STAGGER_STEPS = [
  { id: "1", agent: "planner-01", action: "Scoped workspace packages and token map", ms: "140ms" },
  {
    id: "2",
    agent: "builder-02",
    action: "Wired MotionConfig with reduced-motion fallback",
    ms: "220ms",
  },
  {
    id: "3",
    agent: "builder-02",
    action: "Added NumberFlow rolling counters & sliding pills",
    ms: "180ms",
  },
  {
    id: "4",
    agent: "verifier-03",
    action: "Verified 0 console errors & WCAG AA contrast",
    ms: "310ms",
  },
] as const;

export function MotionPage() {
  const [activeTab, setActiveTab] = useState<(typeof TAB_ITEMS)[number]["value"]>("agents");
  const [tokensUsed, setTokensUsed] = useState(14820);
  const [passRate, setPassRate] = useState(98.4);
  const [activeWorkers, setActiveWorkers] = useState(3);
  const [isLive, setIsLive] = useState(true);
  const [traceOpen, setTraceOpen] = useState(true);
  const [shakeCount, setShakeCount] = useState(0);
  const [branchInput, setBranchInput] = useState("");
  const [staggerKey, setStaggerKey] = useState(1);

  function handleSimulateBurst() {
    setTokensUsed((prev) => prev + Math.floor(1200 + Math.random() * 2800));
    setPassRate((prev) => (prev >= 99.6 ? 94.2 : Number((prev + 0.6).toFixed(1))));
    setActiveWorkers((prev) => (prev >= 6 ? 2 : prev + 1));
  }

  function handleValidateBranch() {
    if (!branchInput.trim()) {
      setShakeCount((prev) => prev + 1);
      toast.error("Branch name is required");
      return;
    }
    toast.success(`Created worktree ${branchInput.trim()}`);
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h2 className="text-2xl font-medium tracking-tight">Motion &amp; Micro-interactions</h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Built on Motion (interruptible springs) and NumberFlow. Every primitive respects{" "}
          <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs">
            prefers-reduced-motion
          </code>{" "}
          and animates only compositor properties.
        </p>
      </header>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Shared Layout · SlidingTabs</CardTitle>
            <CardDescription>
              Spring-driven layoutId pill glides smoothly and redirects mid-flight on rapid clicks
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <SlidingTabs
              items={TAB_ITEMS}
              value={activeTab}
              onValueChange={setActiveTab}
              aria-label="Workspace section preview"
            />
            <div className="rounded-lg border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
              Active panel:{" "}
              <span className="font-mono font-medium text-foreground">{activeTab}</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Number Ticker · NumberFlow</CardTitle>
            <CardDescription>
              Rolling tabular digits for live token counters, worker counts, and check rates
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="grid grid-cols-3 gap-2.5">
              <div className="rounded-lg border bg-muted/40 px-3 py-2">
                <div className="text-xs text-muted-foreground">Workers</div>
                <NumberTicker value={activeWorkers} className="mt-0.5 text-lg font-medium" />
              </div>
              <div className="rounded-lg border bg-muted/40 px-3 py-2">
                <div className="text-xs text-muted-foreground">Tokens</div>
                <NumberTicker value={tokensUsed} className="mt-0.5 text-lg font-medium" />
              </div>
              <div className="rounded-lg border bg-muted/40 px-3 py-2">
                <div className="text-xs text-muted-foreground">Pass rate</div>
                <NumberTicker
                  value={passRate}
                  suffix="%"
                  format={{ minimumFractionDigits: 1, maximumFractionDigits: 1 }}
                  className="mt-0.5 text-lg font-medium"
                />
              </div>
            </div>
            <div>
              <Button size="sm" variant="outline" onClick={handleSimulateBurst}>
                <PlayIcon data-icon="inline-start" />
                Simulate telemetry update
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Copy Morph &amp; Live Status</CardTitle>
            <CardDescription>
              Copy → Check blur morph; ambient pulse &amp; text shimmer run strictly while active
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <CopyButton
                text="bun run design:dev"
                label="Copy command"
                copiedLabel="Copied"
                onCopied={() => toast.success("Copied to clipboard")}
              />
              <CopyButton
                variant="secondary"
                size="sm"
                text="import { Button, SlidingTabs } from '@snap/design';"
                label="Copy import"
              />
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border bg-muted/35 px-3 py-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <LiveBeacon active={isLive} tone={isLive ? "signal" : "positive"} />
                <TextShimmer active={isLive} className="truncate text-xs font-medium">
                  {isLive
                    ? "Thinking through desktop IPC channels…"
                    : "Completed · 0 warnings across 31 primitives"}
                </TextShimmer>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-xs text-muted-foreground">{isLive ? "Live" : "Settled"}</span>
                <Switch
                  checked={isLive}
                  onCheckedChange={setIsLive}
                  aria-label="Toggle live state"
                />
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Rejection Shake · ShakeBox</CardTitle>
            <CardDescription>
              Short 320ms horizontal jitter signals rejected input without blocking modal alerts
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <ShakeBox triggerKey={shakeCount} className="flex items-center gap-2">
              <Input
                value={branchInput}
                onChange={(event) => setBranchInput(event.target.value)}
                aria-invalid={shakeCount > 0 && !branchInput.trim() ? true : undefined}
                placeholder="Leave empty and click Create to test shake"
              />
              <Button onClick={handleValidateBranch}>Create</Button>
            </ShakeBox>
            <p className="text-xs text-muted-foreground">
              Click <strong>Create</strong> with an empty field to trigger the rejection shake and
              non-blocking error toast.
            </p>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Accordion Collapse · CollapsePanel</CardTitle>
            <CardDescription>
              Smooth height reveal + spring chevron for tool-call logs and reasoning traces
            </CardDescription>
          </CardHeader>
          <CardContent>
            <CollapsePanel
              open={traceOpen}
              onOpenChange={setTraceOpen}
              trigger="bun run typecheck && bun run design:build"
              meta="695ms · exit 0"
            >
              <div className="flex flex-col gap-1.5 font-mono text-[11px]">
                <div className="flex items-center gap-2 text-positive">
                  <CheckIcon className="size-3.5" />
                  <span>@snap/design typecheck passed (265ms)</span>
                </div>
                <div className="flex items-center gap-2 text-positive">
                  <CheckIcon className="size-3.5" />
                  <span>@snap/desktop typecheck passed (283ms)</span>
                </div>
                <div className="text-muted-foreground">dist/assets/index.css · 92.1 kB</div>
              </div>
            </CollapsePanel>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center justify-between gap-2">
              <div>
                <CardTitle>Stagger Cascade · StaggerList</CardTitle>
                <CardDescription>
                  45ms staggered fade + 6px rise capped for crisp list reveals
                </CardDescription>
              </div>
              <Button size="sm" variant="outline" onClick={() => setStaggerKey((prev) => prev + 1)}>
                <RefreshCwIcon data-icon="inline-start" />
                Replay
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            <StaggerList key={staggerKey}>
              {STAGGER_STEPS.map((step) => (
                <StaggerItem key={step.id}>
                  <div className="flex h-9 items-center justify-between gap-3 rounded-lg border bg-muted/35 px-3 text-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      <Badge variant="outline" className="font-mono">
                        {step.agent}
                      </Badge>
                      <span className="truncate text-foreground">{step.action}</span>
                    </div>
                    <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                      {step.ms}
                    </span>
                  </div>
                </StaggerItem>
              ))}
            </StaggerList>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
