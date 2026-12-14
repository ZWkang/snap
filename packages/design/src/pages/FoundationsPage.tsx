import {
  CheckIcon,
  CpuIcon,
  GitBranchIcon,
  LayersIcon,
  SearchIcon,
  SettingsIcon,
  TerminalIcon,
} from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Separator } from "../components/ui/separator";
import { ColorPair } from "../workbench/DesignHelpers";

const COLOR_ROLES = [
  {
    name: "Canvas",
    bgClass: "bg-background",
    fgClass: "text-foreground",
    tokens: "background / foreground",
  },
  {
    name: "Card",
    bgClass: "bg-card",
    fgClass: "text-card-foreground",
    tokens: "card / card-foreground",
  },
  {
    name: "Popover",
    bgClass: "bg-popover",
    fgClass: "text-popover-foreground",
    tokens: "popover / popover-foreground",
  },
  {
    name: "Primary Action",
    bgClass: "bg-primary",
    fgClass: "text-primary-foreground",
    tokens: "primary / primary-foreground",
  },
  {
    name: "Secondary",
    bgClass: "bg-secondary",
    fgClass: "text-secondary-foreground",
    tokens: "secondary / secondary-foreground",
  },
  {
    name: "Muted Surface",
    bgClass: "bg-muted",
    fgClass: "text-muted-foreground",
    tokens: "muted / muted-foreground",
  },
  {
    name: "Signal Accent",
    bgClass: "bg-signal",
    fgClass: "text-signal-foreground",
    tokens: "signal / signal-foreground",
  },
  {
    name: "Destructive",
    bgClass: "bg-background",
    fgClass: "text-destructive",
    tokens: "destructive on background",
  },
] as const;

const TYPE_SPECIMENS = [
  {
    token: "Page title",
    spec: "24px / 1.2 / 500 / -0.02em",
    use: "Top-level view header",
    className: "text-2xl font-medium tracking-tight leading-tight",
    sample: "Parallel agent workspace",
  },
  {
    token: "Section title",
    spec: "18px / 1.3 / 500 / -0.01em",
    use: "Group and drawer headers",
    className: "text-lg font-medium tracking-tight",
    sample: "Runtime and verification checks",
  },
  {
    token: "Card title",
    spec: "15px / 1.4 / 500 / 0",
    use: "Card and dialog headers",
    className: "text-[15px] font-medium",
    sample: "Active worktree sessions",
  },
  {
    token: "Body",
    spec: "14px / 1.5 / 400",
    use: "Prose, descriptions",
    className: "text-sm leading-relaxed",
    sample: "Each task slice runs format, lint, typecheck, and tests.",
  },
  {
    token: "Caption",
    spec: "12px / 1.4 / 400",
    use: "Helper text, timestamps",
    className: "text-xs text-muted-foreground",
    sample: "Updated 12s ago · Electron 45.6.1 · Node 22.15",
  },
  {
    token: "Mono figure",
    spec: "13px / 1.4 / tabular",
    use: "Timers, exit codes, paths",
    className: "font-mono text-[13px] font-medium tabular-nums",
    sample: "01:42.84  exit=0  @snap/design",
  },
] as const;

const SPACING_STEPS = [
  { token: "space-1", px: 4, use: "Inline icon gap" },
  { token: "space-2", px: 8, use: "Sibling controls, compact rows" },
  { token: "space-3", px: 12, use: "Control horizontal padding" },
  { token: "space-4", px: 16, use: "Card padding, form grid gap" },
  { token: "space-6", px: 24, use: "Section gap inside a page" },
  { token: "space-8", px: 32, use: "Outer workbench canvas padding" },
] as const;

const RADIUS_STEPS = [
  { token: "rounded-sm", value: "4px", use: "Badges, keycaps" },
  { token: "rounded-md", value: "6px", use: "Menu items, list rows" },
  { token: "rounded-lg", value: "8px", use: "Buttons, inputs, tabs" },
  { token: "rounded-xl", value: "12px", use: "Cards, dialogs, panels" },
] as const;

const MOTION_ROWS = [
  {
    token: "--duration-fast",
    ms: "140ms",
    curve: "cubic-bezier(0.22, 1, 0.36, 1)",
    use: "Hover, press (scale 0.98), toggles",
  },
  {
    token: "--duration-panel",
    ms: "200ms",
    curve: "cubic-bezier(0.22, 1, 0.36, 1)",
    use: "Popovers, dialogs, progress fill",
  },
  {
    token: "prefers-reduced-motion",
    ms: "0ms",
    curve: "instant",
    use: "Disables transitions for reduced motion users",
  },
] as const;

const SAMPLE_ICONS = [
  { name: "Layers", Icon: LayersIcon },
  { name: "Terminal", Icon: TerminalIcon },
  { name: "GitBranch", Icon: GitBranchIcon },
  { name: "Cpu", Icon: CpuIcon },
  { name: "Search", Icon: SearchIcon },
  { name: "Check", Icon: CheckIcon },
  { name: "Settings", Icon: SettingsIcon },
] as const;

export function FoundationsPage({ themeKey }: { themeKey: string }) {
  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h2 className="text-2xl font-medium tracking-tight">Foundations</h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Color roles with live WCAG contrast measurement, type scale, 4px spacing grid, nested
          radii, motion curves, and Lucide icon baseline.
        </p>
      </header>

      <section className="flex flex-col gap-3">
        <h3 className="text-base font-medium">Color roles</h3>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {COLOR_ROLES.map((role) => (
            <ColorPair
              key={role.name}
              name={role.name}
              bgClass={role.bgClass}
              fgClass={role.fgClass}
              tokens={role.tokens}
              themeKey={themeKey}
            />
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <h3 className="text-base font-medium">Typography</h3>
        <Card>
          <CardContent className="pt-4">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b text-xs text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">Role</th>
                    <th className="py-2 pr-4 font-medium">Spec</th>
                    <th className="py-2 pr-4 font-medium">Usage</th>
                    <th className="py-2 font-medium">Specimen</th>
                  </tr>
                </thead>
                <tbody>
                  {TYPE_SPECIMENS.map((row) => (
                    <tr key={row.token} className="border-b last:border-b-0">
                      <td className="py-3 pr-4 text-xs font-medium whitespace-nowrap">
                        {row.token}
                      </td>
                      <td className="py-3 pr-4 font-mono text-xs text-muted-foreground whitespace-nowrap">
                        {row.spec}
                      </td>
                      <td className="py-3 pr-4 text-xs text-muted-foreground">{row.use}</td>
                      <td className="max-w-xs truncate py-3">
                        <span className={row.className}>{row.sample}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Separator className="my-4" />
            <p className="max-w-[68ch] text-sm leading-relaxed text-foreground">
              Running body copy stays under 80 characters per line for comfortable scanning in long
              agent logs and specifications. Inline references such as{" "}
              <code className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs">
                @snap/design/styles.css
              </code>{" "}
              share the same baseline height without shifting surrounding rows.
            </p>
          </CardContent>
        </Card>
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Spacing scale</CardTitle>
            <CardDescription>
              4px base unit · inside groups smaller than between groups
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {SPACING_STEPS.map((step) => (
              <div key={step.token} className="flex items-center gap-3 text-xs">
                <span className="w-16 font-mono text-muted-foreground">{step.token}</span>
                <span className="w-10 font-mono tabular-nums">{step.px}px</span>
                <div className="flex flex-1 items-center gap-3">
                  <div
                    className="h-2.5 rounded-sm bg-signal"
                    style={{ width: `${step.px * 3}px` }}
                  />
                  <span className="text-muted-foreground">{step.use}</span>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Radius &amp; Elevation</CardTitle>
            <CardDescription>
              Nested geometry: inner = outer − padding (minimum 4px)
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-3">
              {RADIUS_STEPS.map((step) => (
                <div
                  key={step.token}
                  className={`flex flex-col gap-1 border bg-muted/40 p-3 ${step.token}`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs font-medium">{step.token}</span>
                    <span className="font-mono text-xs text-muted-foreground">{step.value}</span>
                  </div>
                  <span className="text-xs text-muted-foreground">{step.use}</span>
                </div>
              ))}
            </div>
            <div className="grid grid-cols-3 gap-2 text-xs">
              <div className="rounded-lg bg-background p-2.5 text-muted-foreground">
                Flat · Canvas
              </div>
              <div className="rounded-lg border bg-card p-2.5 text-foreground">Hairline · Card</div>
              <div className="rounded-lg border bg-popover p-2.5 text-foreground shadow-md">
                Raised · Overlay
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Motion</CardTitle>
            <CardDescription>Single easing curve across all interactive controls</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2.5">
            {MOTION_ROWS.map((row) => (
              <div
                key={row.token}
                className="flex items-start justify-between gap-3 border-b pb-2.5 text-xs last:border-b-0 last:pb-0"
              >
                <div className="flex flex-col gap-0.5">
                  <span className="font-mono font-medium">{row.token}</span>
                  <span className="text-muted-foreground">{row.use}</span>
                </div>
                <span className="font-mono tabular-nums text-signal">{row.ms}</span>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Icons</CardTitle>
            <CardDescription>Lucide 16px inside controls, 14px in dense metadata</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-4 text-foreground">
              {SAMPLE_ICONS.map(({ name, Icon }) => (
                <div key={name} className="flex flex-col items-center gap-1.5">
                  <div className="flex size-9 items-center justify-center rounded-lg border bg-muted/40">
                    <Icon className="size-4" />
                  </div>
                  <span className="font-mono text-[11px] text-muted-foreground">{name}</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
