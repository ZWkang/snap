# snap

A local-first macOS screenshot, annotation, screen recording, and video studio desktop app built with Electron, React, Bun, and a native Swift `ScreenCaptureKit` helper.

## Features

- **Capture & Offline OCR**: Multi-display region, window-snap, and fullscreen capture; floating quick-preview chip; offline macOS Vision OCR; automatic sensitive-data detection (API keys, JWTs, private keys, env secrets, emails, phones, IPv4) for fast redaction.
- **Image Studio & Floating Pins**: Non-destructive vector annotations (rectangles, ellipses, lines, curved arrows, freehand/highlighter, inline WYSIWYG text, step counters, spotlight, and solid/mosaic/blur redaction with permanent burn-in), framing presets, local capture library, and always-on-top pin windows with opacity and click-through controls.
- **Native Screen Recording**: `ScreenCaptureKit` MP4 / GIF recording (30 or 60 fps) for regions, windows, or displays, optional system audio and microphone mixing, compact recording HUD, highlight markers, and crash recovery.
- **Video Studio**: Multi-clip timeline (split, `0.5x`–`4x` playback speed, per-clip mute and fade-in), enhanced cursor smoothing and click ripples, auto/manual zoom blocks, timed callouts/spotlights/redactions, still-frame extraction, and export presets (`mp4-original`, `mp4-pr-10mb`, `gif-compact`).

## Requirements

- macOS 13+ (Ventura or later)
- [Bun](https://bun.sh) (CI uses `1.4.2`)
- Xcode Command Line Tools / Swift 6.0+ (for building `native/macos/SnapHelper`)

## Getting Started

```bash
bun install
bun run helper:build
bun run desktop:dev
```

- `bun run helper:build` compiles `native/macos/SnapHelper` and installs the release binary to `apps/desktop/resources/bin/snap-helper`.
- `bun run desktop:dev` launches the Electron app in development mode.
- `bun run desktop:app` builds the helper, bundles the app, and packages a standalone `apps/desktop/dist/snap.app`.
  - By default it signs with a local `Snap Local Dev` keychain certificate (or `SNAP_CODESIGN_IDENTITY`), falling back to ad-hoc signing (`-`). Use a persistent local code-signing identity so macOS Screen Recording and Microphone permissions survive rebuilds.
- `bun run design:dev` starts the standalone `@snap/design` component workbench.

## Default Shortcuts

| Shortcut          | Action                                     |
| ----------------- | ------------------------------------------ |
| `Control+Shift+A` | Area / window screenshot                   |
| `Control+Shift+F` | Fullscreen screenshot to clipboard         |
| `Control+Shift+O` | Area OCR                                   |
| `Control+Shift+V` | Start / stop screen recording              |
| `Control+Shift+K` | Pause / resume recording (while recording) |
| `Control+Shift+M` | Mark highlight (while recording)           |
| `Control+Shift+X` | Discard recording (while recording)        |
| `Control+Shift+H` | Show / hide all floating pins              |
| `Control+Shift+T` | Toggle click-through on active pin         |
| `Control+Shift+L` | Open Studio & capture library              |

## Repository Layout

- `apps/desktop` — Electron main, preload, and React renderer (`@snap/desktop`)
- `packages/core` — Domain models, geometry, history, privacy detection, and video timeline/effects evaluation (`@snap/core`)
- `packages/design` — Design system tokens, `@base-ui/react` / shadcn primitives, and workbench (`@snap/design`, see `packages/design/DESIGN.md`)
- `native/macos/SnapHelper` — Native Swift CLI (`snap-helper`) for ScreenCaptureKit recording, Vision OCR, audio mixing, VideoToolbox/GIF transcoding, and recovery
- `scripts/` — Native helper build, macOS `.app` packaging/codesigning, commit-message and secret checks

## Verification & Conventions

```bash
bun run check
swift test --package-path native/macos/SnapHelper
```

- `bun run check` runs `fmt:check` (`oxfmt`), `lint` (`oxlint`), `typecheck`, `secrets:check`, and `bun test`.
- Use `bun run fmt` and `bun run lint:fix` to auto-format and fix lint issues.
- Commit messages follow Conventional Commits (enforced locally via `.githooks/commit-msg` and in CI).
