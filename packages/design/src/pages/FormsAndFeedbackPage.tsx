import { AlertCircleIcon, FolderOpenIcon, InfoIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Checkbox } from "../components/ui/checkbox";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../components/ui/empty";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "../components/ui/field";
import { Input } from "../components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "../components/ui/input-group";
import { Kbd } from "../components/ui/kbd";
import { Progress, ProgressLabel, ProgressValue } from "../components/ui/progress";
import { RadioGroup, RadioGroupItem } from "../components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Skeleton } from "../components/ui/skeleton";
import { Spinner } from "../components/ui/spinner";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";

const MODEL_OPTIONS = [
  { value: "claude-sonnet", label: "Claude Sonnet" },
  { value: "gpt-codex", label: "GPT Codex" },
  { value: "gemini-pro", label: "Gemini Pro" },
] as const;

export function FormsAndFeedbackPage() {
  const [query, setQuery] = useState("");
  const [model, setModel] = useState("claude-sonnet");
  const [isolation, setIsolation] = useState("worktree");
  const [autoCheck, setAutoCheck] = useState(true);
  const [notifyDone, setNotifyDone] = useState(true);
  const [keepLogs, setKeepLogs] = useState(false);
  const [progress, setProgress] = useState(72);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h2 className="text-2xl font-medium tracking-tight">Forms &amp; Feedback</h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          FieldGroup + Field form composition, validation states, selection controls, progress,
          loading skeletons, empty states, and non-blocking toasts.
        </p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle>Inputs, Select &amp; Textarea</CardTitle>
          <CardDescription>
            Typical, helper text, invalid (data-invalid + aria-invalid), and disabled states
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup className="grid gap-5 md:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="ff-search">Command search</FieldLabel>
              <InputGroup>
                <InputGroupAddon align="inline-start">
                  <SearchIcon />
                </InputGroupAddon>
                <InputGroupInput
                  id="ff-search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Filter sessions or tasks"
                />
                <InputGroupAddon align="inline-end">
                  {query ? (
                    <InputGroupButton onClick={() => setQuery("")}>Clear</InputGroupButton>
                  ) : (
                    <Kbd>⌘K</Kbd>
                  )}
                </InputGroupAddon>
              </InputGroup>
              <FieldDescription>Matches session title, branch, or active agent.</FieldDescription>
            </Field>

            <Field>
              <FieldLabel htmlFor="ff-model">Default model</FieldLabel>
              <Select
                value={model}
                onValueChange={(value) => {
                  if (value) setModel(value);
                }}
              >
                <SelectTrigger id="ff-model" className="w-full">
                  <SelectValue placeholder="Choose model" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {MODEL_OPTIONS.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <FieldDescription>Applied to newly launched agent sessions.</FieldDescription>
            </Field>

            <Field data-invalid>
              <FieldLabel htmlFor="ff-path">Repository path (invalid)</FieldLabel>
              <Input id="ff-path" aria-invalid defaultValue="/Users/alice/missing-repo" />
              <FieldDescription>
                Directory not found. Select an existing Git repository.
              </FieldDescription>
            </Field>

            <Field data-disabled>
              <FieldLabel htmlFor="ff-readonly">Workspace package (disabled)</FieldLabel>
              <Input id="ff-readonly" disabled defaultValue="@snap/design" />
              <FieldDescription>Managed by workspace root configuration.</FieldDescription>
            </Field>

            <Field className="md:col-span-2">
              <FieldLabel htmlFor="ff-prompt">Initial task instructions</FieldLabel>
              <Textarea
                id="ff-prompt"
                rows={3}
                defaultValue="Keep changes minimal and run bun run check before finishing."
              />
            </Field>
          </FieldGroup>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Selection Controls</CardTitle>
          <CardDescription>
            FieldSet + FieldLegend grouping for checkboxes, radios, and switches
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-6 md:grid-cols-3">
          <FieldSet>
            <FieldLegend variant="label">Workspace isolation</FieldLegend>
            <RadioGroup
              value={isolation}
              onValueChange={(value) => {
                if (typeof value === "string") setIsolation(value);
              }}
            >
              <Field orientation="horizontal">
                <RadioGroupItem value="worktree" id="iso-worktree" />
                <FieldLabel htmlFor="iso-worktree">Isolated Git worktree</FieldLabel>
              </Field>
              <Field orientation="horizontal">
                <RadioGroupItem value="shared" id="iso-shared" />
                <FieldLabel htmlFor="iso-shared">Current working tree</FieldLabel>
              </Field>
            </RadioGroup>
          </FieldSet>

          <FieldSet>
            <FieldLegend variant="label">Verification hooks</FieldLegend>
            <FieldGroup className="gap-2.5">
              <Field orientation="horizontal">
                <Checkbox
                  id="chk-notify"
                  checked={notifyDone}
                  onCheckedChange={(value) => setNotifyDone(Boolean(value))}
                />
                <FieldLabel htmlFor="chk-notify">Notify on check pass</FieldLabel>
              </Field>
              <Field orientation="horizontal">
                <Checkbox
                  id="chk-logs"
                  checked={keepLogs}
                  onCheckedChange={(value) => setKeepLogs(Boolean(value))}
                />
                <FieldLabel htmlFor="chk-logs">Archive raw stdout logs</FieldLabel>
              </Field>
            </FieldGroup>
          </FieldSet>

          <FieldSet>
            <FieldLegend variant="label">Automation</FieldLegend>
            <Field orientation="horizontal" className="items-center justify-between">
              <div className="flex flex-col gap-0.5">
                <FieldLabel htmlFor="sw-auto">Auto-run checks</FieldLabel>
                <FieldDescription>Run after every task slice</FieldDescription>
              </div>
              <Switch id="sw-auto" checked={autoCheck} onCheckedChange={setAutoCheck} />
            </Field>
          </FieldSet>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Alerts, Progress &amp; Toasts</CardTitle>
            <CardDescription>
              Inline callouts, signal progress bar, and non-blocking toasts
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <Alert>
              <InfoIcon />
              <AlertTitle>IPC bridge ready</AlertTitle>
              <AlertDescription>
                Electron main process responded in 3ms with workspace bindings attached.
              </AlertDescription>
            </Alert>

            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertTitle>Typecheck failed in 1 file</AlertTitle>
              <AlertDescription>
                Fix the missing export in packages/design before merging this branch.
              </AlertDescription>
            </Alert>

            <Progress value={progress}>
              <ProgressLabel>Verification suite</ProgressLabel>
              <ProgressValue />
            </Progress>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setProgress((prev) => (prev >= 100 ? 20 : Math.min(100, prev + 14)))}
              >
                Advance progress
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  toast.success("Checks passed", {
                    description: "Format, lint, typecheck, and 6 tests succeeded.",
                  })
                }
              >
                Success toast
              </Button>
              <Button
                size="sm"
                variant="destructive"
                onClick={() =>
                  toast.error("Agent run stopped", {
                    description: "Background process exited with code 143.",
                  })
                }
              >
                Error toast
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Loading &amp; Empty States</CardTitle>
            <CardDescription>Dedicated Spinner, Skeleton, and Empty components</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex items-center gap-3 rounded-lg border p-3">
              <Spinner />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-3.5 w-44" />
                <Skeleton className="h-3 w-64" />
              </div>
            </div>

            <Empty className="border py-6">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderOpenIcon />
                </EmptyMedia>
                <EmptyTitle>No active sessions</EmptyTitle>
                <EmptyDescription>
                  Start a new agent run to inspect live logs, file diffs, and check results.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" onClick={() => toast("Created new agent session")}>
                  <PlusIcon data-icon="inline-start" />
                  New session
                </Button>
              </EmptyContent>
            </Empty>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
