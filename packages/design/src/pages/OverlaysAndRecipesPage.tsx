import {
  CheckIcon,
  CommandIcon,
  CopyIcon,
  GitBranchIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  PlayIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../components/ui/alert-dialog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "../components/ui/card";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "../components/ui/command";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { Field, FieldGroup, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Kbd } from "../components/ui/kbd";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "../components/ui/popover";
import { ScrollArea } from "../components/ui/scroll-area";
import { Separator } from "../components/ui/separator";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "../components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/ui/tooltip";
import { DoDontPair } from "../workbench/DesignHelpers";

const AGENT_LOGS = [
  {
    time: "21:54:02",
    agent: "planner-01",
    msg: "Mapped @snap/design exports and Tailwind @source",
  },
  {
    time: "21:54:18",
    agent: "builder-02",
    msg: "Added 31 Base UI + shadcn primitives to packages/design",
  },
  {
    time: "21:54:41",
    agent: "builder-02",
    msg: "Applied Graphite Instrument tokens in styles.css",
  },
  { time: "21:55:12", agent: "verifier-03", msg: "oxlint packages/design: 0 warnings, 0 errors" },
  { time: "21:55:19", agent: "verifier-03", msg: "vite build succeeded in 270ms" },
  { time: "21:55:24", agent: "verifier-03", msg: "electron-vite build succeeded in 365ms" },
] as const;

export function OverlaysAndRecipesPage() {
  const [commandOpen, setCommandOpen] = useState(false);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h2 className="text-2xl font-medium tracking-tight">Overlays, Command &amp; Recipes</h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Interactive triggers for every v1 overlay primitive, DESIGN.md Do/Don&apos;t rules, and a
          composed desktop inspector recipe.
        </p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle>Overlays &amp; Command Palette</CardTitle>
          <CardDescription>
            Base UI portals handle focus trapping, Escape dismissal, and viewport collision
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-2.5">
          <Dialog>
            <DialogTrigger render={<Button variant="outline">Open Dialog</Button>} />
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Create isolated worktree</DialogTitle>
                <DialogDescription>
                  Branch a clean copy of the workspace for parallel agent execution.
                </DialogDescription>
              </DialogHeader>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="dlg-branch">Branch name</FieldLabel>
                  <Input id="dlg-branch" defaultValue="feat/design-system-v1" />
                </Field>
              </FieldGroup>
              <DialogFooter>
                <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
                <DialogClose
                  render={
                    <Button
                      onClick={() => toast.success("Created worktree feat/design-system-v1")}
                    />
                  }
                >
                  Create worktree
                </DialogClose>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          <AlertDialog>
            <AlertDialogTrigger
              render={
                <Button variant="destructive">
                  <Trash2Icon data-icon="inline-start" />
                  AlertDialog
                </Button>
              }
            />
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Stop running session?</AlertDialogTitle>
                <AlertDialogDescription>
                  Stopping terminates the active worker process. Uncommitted edits remain on disk.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep running</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() => toast.error("Session stopped")}
                >
                  Stop session
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <Sheet>
            <SheetTrigger
              render={
                <Button variant="outline">
                  <PanelRightIcon data-icon="inline-start" />
                  Right Sheet
                </Button>
              }
            />
            <SheetContent>
              <SheetHeader>
                <SheetTitle>Session inspector</SheetTitle>
                <SheetDescription>
                  Live telemetry and recent events for the active workspace run.
                </SheetDescription>
              </SheetHeader>
              <div className="flex flex-col gap-3 px-4">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">Status</span>
                  <Badge variant="signal">Running 01:42</Badge>
                </div>
                <Separator />
                <ScrollArea className="h-56 rounded-lg border p-3">
                  <div className="flex flex-col gap-2.5">
                    {AGENT_LOGS.map((entry) => (
                      <div key={entry.time} className="flex flex-col gap-0.5 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-muted-foreground tabular-nums">
                            {entry.time}
                          </span>
                          <span className="font-mono font-medium">{entry.agent}</span>
                        </div>
                        <span className="text-muted-foreground">{entry.msg}</span>
                      </div>
                    ))}
                  </div>
                </ScrollArea>
              </div>
              <SheetFooter>
                <SheetClose render={<Button variant="outline" />}>Close</SheetClose>
              </SheetFooter>
            </SheetContent>
          </Sheet>

          <Popover>
            <PopoverTrigger
              render={
                <Button variant="outline">
                  <SlidersHorizontalIcon data-icon="inline-start" />
                  Popover
                </Button>
              }
            />
            <PopoverContent align="start">
              <PopoverHeader>
                <PopoverTitle>Display density</PopoverTitle>
                <PopoverDescription>
                  Row height defaults to 36px across lists and navigation menus.
                </PopoverDescription>
              </PopoverHeader>
              <div className="flex items-center justify-between pt-1 text-xs">
                <span className="text-muted-foreground">Current preset</span>
                <span className="font-mono font-medium">Crisp · 140ms</span>
              </div>
            </PopoverContent>
          </Popover>

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button variant="outline">
                  <MoreHorizontalIcon data-icon="inline-start" />
                  DropdownMenu
                </Button>
              }
            />
            <DropdownMenuContent align="start">
              <DropdownMenuGroup>
                <DropdownMenuLabel>Session actions</DropdownMenuLabel>
                <DropdownMenuItem onClick={() => toast("Re-ran bun run check")}>
                  <PlayIcon />
                  Run checks
                  <DropdownMenuShortcut>⌘R</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => toast("Copied session ID")}>
                  <CopyIcon />
                  Copy ID
                  <DropdownMenuShortcut>⌘C</DropdownMenuShortcut>
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => toast.error("Discarded draft")}
                >
                  <Trash2Icon />
                  Discard changes
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button onClick={() => setCommandOpen(true)}>
            <CommandIcon data-icon="inline-start" />
            Command Palette
            <Kbd>⌘K</Kbd>
          </Button>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button variant="ghost" size="icon" aria-label="Settings">
                  <SettingsIcon />
                </Button>
              }
            />
            <TooltipContent>Open workspace preferences</TooltipContent>
          </Tooltip>

          <CommandDialog open={commandOpen} onOpenChange={setCommandOpen}>
            <CommandInput placeholder="Type a command or search sessions..." />
            <CommandList>
              <CommandEmpty>No matching commands.</CommandEmpty>
              <CommandGroup heading="Workspace">
                <CommandItem
                  onSelect={() => {
                    setCommandOpen(false);
                    toast.success("Started new agent run");
                  }}
                >
                  <PlayIcon />
                  <span>Start new agent run</span>
                  <CommandShortcut>⌘N</CommandShortcut>
                </CommandItem>
                <CommandItem
                  onSelect={() => {
                    setCommandOpen(false);
                    toast("Executed bun run check");
                  }}
                >
                  <TerminalIcon />
                  <span>Run bun run check</span>
                  <CommandShortcut>⌘⇧C</CommandShortcut>
                </CommandItem>
              </CommandGroup>
              <CommandSeparator />
              <CommandGroup heading="Git">
                <CommandItem
                  onSelect={() => {
                    setCommandOpen(false);
                    toast("Opened worktree selector");
                  }}
                >
                  <GitBranchIcon />
                  <span>Switch worktree branch</span>
                  <CommandShortcut>⇧⌘B</CommandShortcut>
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </CommandDialog>
        </CardContent>
      </Card>

      <section className="flex flex-col gap-4">
        <h3 className="text-base font-medium">Do and Don&apos;t</h3>
        <DoDontPair
          title="Use semantic tokens and Badge variants instead of raw colors"
          doLabel="Semantic tokens adapt cleanly across Light and Dark without manual dark: overrides."
          dontLabel="Raw Tailwind color utilities drift out of the neutral ramp and break theme consistency."
          doExample={
            <div className="flex items-center gap-2">
              <Badge variant="positive">
                <CheckIcon data-icon="inline-start" />
                Check Passed
              </Badge>
              <Badge variant="signal">Running 01:42</Badge>
            </div>
          }
          dontExample={
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-green-500 px-3 py-1 text-xs font-bold text-white shadow-lg shadow-green-500/40">
                Check Passed!
              </span>
              <span className="rounded-full bg-gradient-to-r from-indigo-500 to-purple-500 px-3 py-1 text-xs text-white">
                Running
              </span>
            </div>
          }
        />

        <DoDontPair
          title="Write concrete, active button labels"
          doLabel="Name the exact action so buttons and resulting toast messages share one vocabulary."
          dontLabel="Generic verbs like Submit or OK force users to re-read the entire dialog."
          doExample={
            <div className="flex items-center gap-2">
              <Button size="sm">Save changes</Button>
              <Button size="sm" variant="destructive">
                Stop session
              </Button>
            </div>
          }
          dontExample={
            <div className="flex items-center gap-2">
              <Button size="sm">Submit</Button>
              <Button size="sm" variant="destructive">
                OK
              </Button>
            </div>
          }
        />
      </section>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle>Composed Recipe · Agent Session Card</CardTitle>
              <CardDescription>
                Realistic desktop surface built strictly from @snap/design tokens and primitives
              </CardDescription>
            </div>
            <Badge variant="signal" className="font-mono tabular-nums">
              Running 01:42
            </Badge>
          </div>
        </CardHeader>
        <CardContent>
          <ScrollArea className="h-44 rounded-lg border bg-muted/30 p-3">
            <div className="flex flex-col gap-2">
              {AGENT_LOGS.map((entry) => (
                <div
                  key={entry.time}
                  className="grid grid-cols-[64px_88px_1fr] items-baseline gap-3 text-xs"
                >
                  <span className="font-mono text-muted-foreground tabular-nums">{entry.time}</span>
                  <span className="font-mono font-medium text-foreground">{entry.agent}</span>
                  <span className="truncate text-muted-foreground">{entry.msg}</span>
                </div>
              ))}
            </div>
          </ScrollArea>
        </CardContent>
        <CardFooter className="justify-between">
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            6 events · 0 warnings · @snap/design
          </span>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => toast("Copied 6 log lines")}>
              <CopyIcon data-icon="inline-start" />
              Copy log
            </Button>
            <Button size="sm" onClick={() => toast.success("Verification checks passed")}>
              <CheckIcon data-icon="inline-start" />
              Approve diff
            </Button>
          </div>
        </CardFooter>
      </Card>
    </div>
  );
}
