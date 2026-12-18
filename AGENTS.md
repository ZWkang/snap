# AGENTS.md

Keep changes minimal and run `bun run check` before finishing.

## Workspace Skills & Plugins

- **`ponytail`** (`.agents/skills/ponytail*`): Default minimal-change and anti-bloat discipline (`ponytail` default `full`, `ponytail-review`, `ponytail-audit`, `ponytail-debt`, `ponytail-help`). Mark intentional deferrals with `shortcut: <limit>, <when to upgrade>`.
- **`pstack`** (`.agents/plugins/pstack/`, upstream `backnotprop/pstack` v0.15.51): Deep investigation, design, and verification workflows (`/pstack:poteto-mode`, `/pstack:how`, `/pstack:why`, `/pstack:architect`, `/pstack:tdd`, `/pstack:blast-radius`, `/pstack:interrogate`, `/pstack:no-comments`, `/pstack:unslop`).
  - **Antigravity**: Read `.agents/plugins/pstack/docs/harness/antigravity.md` once per session before invoking `pstack` subagents or Cursor-named primitives.
  - **Codex**: Read the needed `.agents/plugins/pstack/skills/<name>/SKILL.md` or `poteto-mode/playbooks/<name>.md` directly by path.
- **UI & Multi-Agent**: Use `.agents/skills/` UI skills (`ui-anti-patterns`, `frontend-design`, `shadcn`, `interface-craft`, `animation-vocabulary`, `web-design-guidelines`) for design/UI work, and `snap-orchestration` for Orca multi-agent dispatch. Always check `ui-anti-patterns` before designing, coding, or reviewing UI/interaction/copy/floating-window changes, and append newly discovered bad UI patterns to it.
- **Review Redlines & Eval**: Check `REVIEW.md` alongside `ponytail-review` during code review for `snap`-specific non-UI failure modes (recording lifecycle, VFR/redaction, atomic storage/recovery, DPI/IPC). Use `.agents/skills/review-eval` to build historical-bug review evals and validate additions, edits, or pruning to `REVIEW.md` / `ui-anti-patterns` against clean controls and a held-out split.
- **Privacy Redline (`no-personal-info`, `.agents/skills/no-personal-info`)**: Hard redline — never commit real personal or corporate info (OS usernames in `/Users/...` or `C:\Users\...` paths, real names, hostnames, personal/work emails, internal domains/codenames, credentials, or work-identity Git commits). Use safe placeholders (`/Users/alice/...`, `@example.com`), verify local `git config user.email`, and run `.agents/skills/no-personal-info/scripts/audit-privacy.py` + `bun run secrets:check` before committing or pushing.

## Task Routing

| Task Scope                                                       | Primary Skills / Playbooks                                                                                                       |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Routine feature, fix, refactor, dependency choice                | `ponytail` (`full` default)                                                                                                      |
| UI layout, interaction, copy, toast, or floating-window work     | `ui-anti-patterns` + relevant `.agents/skills/` UI skills (`interface-craft`, `shadcn`, `frontend-design`)                       |
| Unfamiliar subsystem, architecture, shared IPC/Core contract     | `/pstack:how`, `/pstack:why`, `/pstack:architect` + `ponytail`                                                                   |
| Reproducible bug, Electron Main, multi-display, Swift helper     | `.agents/plugins/pstack/skills/poteto-mode/playbooks/bug-fix.md` (or `runtime-forensics.md`) + `/pstack:tdd`                     |
| Code review / cross-agent review                                 | `ponytail-review` + `REVIEW.md` (`+ ui-anti-patterns` for UI; `+ /pstack:blast-radius` / `interrogate` for high-risk IPC/native) |
| Review rule eval / calibration (`REVIEW.md`, `ui-anti-patterns`) | `review-eval` (+ `pstack` `eval.md` / `hillclimb.md` discipline)                                                                 |
| Repo cleanup, bloat/risk audit, prose & comment hygiene          | `ponytail-audit`, `ponytail-debt`, `/pstack:no-comments`, `/pstack:unslop`                                                       |
| Sample paths/emails, fixtures, git commit / push / release       | `no-personal-info` (hard redline; run `bun run secrets:check` + privacy audit)                                                   |
