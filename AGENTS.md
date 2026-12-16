# AGENTS.md

Keep changes minimal and run `bun run check` before finishing.

## Workspace Skills & Plugins

- **`ponytail`** (`.agents/skills/ponytail*`): Default minimal-change and anti-bloat discipline (`ponytail` default `full`, `ponytail-review`, `ponytail-audit`, `ponytail-debt`, `ponytail-help`). Mark intentional deferrals with `shortcut: <limit>, <when to upgrade>`.
- **`pstack`** (`.agents/plugins/pstack/`, upstream `backnotprop/pstack` v0.15.51): Deep investigation, design, and verification workflows (`/pstack:poteto-mode`, `/pstack:how`, `/pstack:why`, `/pstack:architect`, `/pstack:tdd`, `/pstack:blast-radius`, `/pstack:interrogate`, `/pstack:no-comments`, `/pstack:unslop`).
  - **Antigravity**: Read `.agents/plugins/pstack/docs/harness/antigravity.md` once per session before invoking `pstack` subagents or Cursor-named primitives.
  - **Codex**: Read the needed `.agents/plugins/pstack/skills/<name>/SKILL.md` or `poteto-mode/playbooks/<name>.md` directly by path.
- **UI & Multi-Agent**: Use `.agents/skills/` UI skills (`ui-anti-patterns`, `frontend-design`, `shadcn`, `interface-craft`, `animation-vocabulary`, `web-design-guidelines`) for design/UI work, and `snap-orchestration` for Orca multi-agent dispatch. Always check `ui-anti-patterns` before designing, coding, or reviewing UI/interaction/copy/floating-window changes, and append newly discovered bad UI patterns to it.

## Task Routing

| Task Scope                                                   | Primary Skills / Playbooks                                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Routine feature, fix, refactor, dependency choice            | `ponytail` (`full` default)                                                                                  |
| UI layout, interaction, copy, toast, or floating-window work | `ui-anti-patterns` + relevant `.agents/skills/` UI skills (`interface-craft`, `shadcn`, `frontend-design`)   |
| Unfamiliar subsystem, architecture, shared IPC/Core contract | `/pstack:how`, `/pstack:why`, `/pstack:architect` + `ponytail`                                               |
| Reproducible bug, Electron Main, multi-display, Swift helper | `.agents/plugins/pstack/skills/poteto-mode/playbooks/bug-fix.md` (or `runtime-forensics.md`) + `/pstack:tdd` |
| Code review / cross-agent review                             | `ponytail-review` (+ `/pstack:blast-radius` or `/pstack:interrogate` for high-risk IPC/native changes)       |
| Repo cleanup, bloat/risk audit, prose & comment hygiene      | `ponytail-audit`, `ponytail-debt`, `/pstack:no-comments`, `/pstack:unslop`                                   |
