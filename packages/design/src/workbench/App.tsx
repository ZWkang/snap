import { LayersIcon, MoonIcon, SearchIcon, SunIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import { MotionProvider } from "../components/motion/MotionProvider";
import { SPRING_SNAPPY, TRANSITION_FAST } from "../components/motion/presets";
import { ThemeSwitcher } from "../components/motion/ThemeSwitcher";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "../components/ui/command";
import { Kbd } from "../components/ui/kbd";
import { Separator } from "../components/ui/separator";
import { Toaster } from "../components/ui/sonner";
import { TooltipProvider } from "../components/ui/tooltip";
import { useTheme } from "../lib/theme";
import { cn } from "../lib/utils";
import { DESIGN_PAGES, type DesignPageEntry } from "../pages";

const CATEGORIES: readonly DesignPageEntry["category"][] = ["Foundations", "Components", "Pages"];

export function WorkbenchApp() {
  const { preference, resolved, setPreference } = useTheme("system");
  const [activeId, setActiveId] = useState<string>(() => {
    const hashId = window.location.hash.replace(/^#/, "");
    if (hashId && DESIGN_PAGES.some((page) => page.id === hashId)) {
      return hashId;
    }
    return DESIGN_PAGES[0]?.id ?? "foundations";
  });
  const [cmdOpen, setCmdOpen] = useState(false);

  const activeEntry = DESIGN_PAGES.find((page) => page.id === activeId) ?? DESIGN_PAGES[0];
  const ActivePage = activeEntry?.component;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCmdOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <MotionProvider>
      <TooltipProvider>
        <div className="flex min-h-screen bg-background text-foreground">
          <aside className="flex w-64 shrink-0 flex-col border-r border-sidebar-border bg-sidebar p-4">
            <div className="flex items-center gap-2.5 px-1 pb-3">
              <div className="flex size-8 items-center justify-center rounded-lg border bg-signal-soft text-signal shadow-[var(--shadow-btn-secondary)]">
                <LayersIcon className="size-4" />
              </div>
              <div className="flex flex-col">
                <span className="text-sm font-medium leading-tight">@snap/design</span>
                <span className="text-xs text-muted-foreground">v1 · 31 UI + 7 motion</span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setCmdOpen(true)}
              className="mb-3 flex h-8 items-center justify-between rounded-lg border bg-card px-2.5 text-xs text-muted-foreground shadow-[var(--shadow-btn-secondary)] transition-colors hover:text-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <span className="flex items-center gap-1.5">
                <SearchIcon className="size-3.5" />
                Jump to section
              </span>
              <Kbd>⌘K</Kbd>
            </button>

            <Separator className="mb-3" />

            <nav className="flex flex-1 flex-col gap-4" aria-label="Design workbench navigation">
              {CATEGORIES.map((category) => {
                const items = DESIGN_PAGES.filter((page) => page.category === category);
                if (items.length === 0) return null;
                return (
                  <div key={category} className="flex flex-col gap-1">
                    <span className="px-2 text-xs font-medium text-muted-foreground">
                      {category}
                    </span>
                    {items.map((page) => {
                      const isActive = page.id === activeEntry?.id;
                      return (
                        <button
                          key={page.id}
                          type="button"
                          onClick={() => setActiveId(page.id)}
                          aria-current={isActive ? "page" : undefined}
                          className={cn(
                            "relative flex h-9 items-center rounded-md px-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                            isActive
                              ? "font-medium text-sidebar-accent-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {isActive ? (
                            <motion.span
                              layoutId="workbench-nav-active"
                              transition={SPRING_SNAPPY}
                              className="absolute inset-0 rounded-md border border-border bg-sidebar-accent shadow-[var(--shadow-btn-secondary)]"
                            />
                          ) : null}
                          <span className="relative z-10 truncate">{page.title}</span>
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </nav>

            <div className="pt-4">
              <ThemeSwitcher
                value={preference}
                resolved={resolved}
                onValueChange={setPreference}
                className="w-full"
              />
            </div>
          </aside>

          <main className="flex-1 overflow-y-auto px-8 py-8">
            <div className="mx-auto max-w-5xl">
              <AnimatePresence mode="wait" initial={false}>
                {ActivePage && activeEntry ? (
                  <motion.div
                    key={activeEntry.id}
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -4 }}
                    transition={TRANSITION_FAST}
                  >
                    <ActivePage themeKey={resolved} />
                  </motion.div>
                ) : null}
              </AnimatePresence>
            </div>
          </main>

          <CommandDialog open={cmdOpen} onOpenChange={setCmdOpen}>
            <CommandInput placeholder="Jump to design section or switch theme..." />
            <CommandList>
              <CommandEmpty>No matching section.</CommandEmpty>
              <CommandGroup heading="Sections">
                {DESIGN_PAGES.map((page) => (
                  <CommandItem
                    key={page.id}
                    onSelect={() => {
                      setActiveId(page.id);
                      setCmdOpen(false);
                    }}
                  >
                    <span>{page.title}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
              <CommandGroup heading="Theme">
                <CommandItem
                  onSelect={() => {
                    setPreference("light");
                    setCmdOpen(false);
                  }}
                >
                  <SunIcon />
                  <span>Switch to Light theme</span>
                </CommandItem>
                <CommandItem
                  onSelect={() => {
                    setPreference("dark");
                    setCmdOpen(false);
                  }}
                >
                  <MoonIcon />
                  <span>Switch to Dark theme</span>
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </CommandDialog>

          <Toaster theme={resolved} position="bottom-right" />
        </div>
      </TooltipProvider>
    </MotionProvider>
  );
}
