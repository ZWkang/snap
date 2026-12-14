# snap Design System (v1)

## 1. Product Direction

- **Product**: `snap` Desktop — an Electron + React desktop screenshot & annotation studio designed for fast, exact capture workflows.
- **Character**: Exact, restrained, operational.
- **World**: Precision studio instruments and desktop developer tools. Neutral graphite surfaces stay quiet while state changes and live activity read immediately.
- **Moments**: Live agent execution status, verification checks, and command-first navigation.
- **Signature**: Pure monochrome graphite surfaces (Vercel / Cursor style), crisp 1px hairlines, nested border radii (`inner = outer - padding`), tabular figures for all timings/counts/versions, and clean neutral focus rings; color is reserved strictly for semantic states (positive, warning, destructive).

## 2. Architecture Rule: Reuse Primitives, Own Decoration

- All accessibility, keyboard navigation, focus traps, portals, and state machines come from `@base-ui/react` + `shadcn/ui` (`base-nova` geometry) + `sonner` + `lucide-react`.
- `@snap/design` owns only:
  1. Semantic design tokens (`src/styles.css`)
  2. Light/Dark decoration variants on UI primitives (`src/components/ui/`)
  3. Reusable page designs and the interactive design workbench (`src/pages/`, `src/workbench/`)
- `apps/desktop` imports `@snap/design` and `@snap/design/styles.css` directly and never duplicates base UI primitives.

## 3. Core Tokens

### Colors (Hex)

| Role              | Light     | Dark      | Usage                                             |
| ----------------- | --------- | --------- | ------------------------------------------------- |
| Background        | `#fafafa` | `#000000` | Main canvas floor (Vercel Pure Black dark)        |
| Card / Popover    | `#ffffff` | `#0a0a0a` | Elevated surfaces and solid hairline overlays     |
| Secondary / Muted | `#f4f4f5` | `#141416` | Soft fills, inactive controls, secondary buttons  |
| Primary           | `#171717` | `#ededed` | High-contrast primary actions (off-white on dark) |
| Muted Text        | `#6e6e73` | `#9a9aa2` | Captions, metadata, timestamps (≥ 4.5:1)          |
| Signal / Active   | `#171717` | `#ededed` | Monochrome active badges, live progress, keybars  |
| Focus Ring        | `#52525b` | `#a1a1aa` | Crisp 1px border + 2px subtle neutral focus aura  |
| Positive          | `#15803d` | `#4cc38a` | Verified checks and passed states                 |
| Warning           | `#b45309` | `#f59e0b` | Needs review or paused states                     |
| Destructive       | `#dc2626` | `#f87171` | Errors, invalid fields, stop/delete actions       |

### Typography

- **Interface**: Bundled `Geist Variable` (`@fontsource-variable/geist`), system sans fallback (`-apple-system`, `PingFang SC`).
- **Code & Figures**: Bundled `JetBrains Mono Variable` (`@fontsource-variable/jetbrains-mono`) with `font-variant-numeric: tabular-nums`.
- **Weights**: `400` body, `500` headings/controls/labels, `600` strong emphasis only. Never `800–900`.

### Materials, Spacing, Radius & Motion

- **Materials**: Solid opaque Vercel surfaces (`#0a0a0a` / `#ffffff`) with crisp 1px hairlines (`--shadow-overlay`), subtle top specular bevel on keycap buttons and cards (`--shadow-btn-primary`, `--shadow-btn-secondary`, `--shadow-card`), and on-demand floating contextual pills in Studio (zero blurred glass overhead; Domain B `--ink-*` 7-color annotation inks stay theme-invariant).
- **Grid**: 4px base (`4, 8, 12, 16, 20, 24, 32`). Standard row height `36px` (`2.25rem`).
- **Radius**: `4px` badges/keycaps (`rounded-sm`), `6px` menu/list items (`rounded-md`), `8px` controls (`rounded-lg`), `12px` cards/dialogs (`rounded-xl`).
- **Motion**: Powered by `motion/react` + `@number-flow/react` via `MotionProvider` (`reducedMotion="user"`). Interruptible spring `SPRING_SNAPPY` (`visualDuration: 0.22, bounce: 0.14`) for shared layout tabs/nav pills; `140ms cubic-bezier(0.22, 1, 0.36, 1)` for micro-states; button active press `scale(0.98)`; ambient shimmer/beacon strictly on live running states.

## 4. Do's and Don'ts

- **Do** use semantic classes (`bg-background`, `text-muted-foreground`, `bg-signal-soft text-signal`) so Light and Dark themes switch automatically.
- **Do** pair `Field` + `FieldLabel` + `FieldDescription` with `data-invalid` / `aria-invalid` for form errors.
- **Do** use `Spinner` + `disabled` inside `Button` for loading states, and `Skeleton` / `Empty` for loading and empty panels.
- **Do** use active voice and specific verbs (`Save changes`, `Stop session`, `Run check`).
- **Don't** use raw Tailwind color utilities (`bg-blue-500`, `text-emerald-600`) or manual `dark:` color overrides in pages.
- **Don't** use emojis as UI icons, decorative gradients, colored shadows, or `transition-all` on interactive controls.
- **Don't** use `space-y-*` / `space-x-*`; always use `flex` with `gap-*`.
