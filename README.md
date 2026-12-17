# snap

A local-first desktop screenshot, annotation, screen recording, and video studio app for **macOS** and **Windows**, built with Electron, React, Bun, and platform-native helpers.

## Features

- **Capture & Offline OCR**: Multi-display region, hover-to-act window-snap (with Z-order cycling, magnetic guides, and optional macOS `AXUIElement` sub-control snapping), fullscreen, delayed countdown, repeat-last-selection, and 2D horizontal-drift scrolling long-screenshot capture (with external HUD tail preview); floating quick-preview chip; offline OCR (macOS Vision + QR/barcode detection / Windows WinRT `Windows.Media.Ocr` + offline QR detection) with structured Table OCR (Markdown Table & TSV export); automatic sensitive-data detection (API keys, JWTs, private keys, env secrets, emails, phones, IPv4) for fast redaction.
- **Image Studio, Library & Floating Pins**: Non-destructive vector annotations (rectangles, ellipses, lines, curved arrows, freehand/highlighter, inline WYSIWYG text with editable backgrounds, step counters, spotlight, Loupe magnifier, Cutout strip removal, Image Overlay stickers, and solid/mosaic/blur redaction with permanent burn-in), framing presets, configurable PNG/JPEG format and export scale (`Original` / `1x` / `AI 1568px`), local capture library with retention policy and batch delete/export, standalone Settings Center, and always-on-top pin windows (including clipboard pin) with OCR, save, opacity, and click-through controls.
- **Screen Recording**:
  - **macOS**: Native `ScreenCaptureKit` MP4 / GIF recording (30 or 60 fps) with system audio & microphone mixing, optional `CGEventTap` shortcut/keystroke overlay, highlight markers, and crash recovery.
  - **Windows**: `ffmpeg` (`gdigrab` + DirectShow audio) region & fullscreen fragmented MP4 / GIF recording, pause/resume segment concat, cursor/click/keystroke telemetry & live shortcut overlay (with password-field protection), highlight markers, and crash recovery (degrades gracefully if `ffmpeg` / `ffprobe` is not installed).
- **Video Studio**: Multi-clip timeline (split, `0.5x`–`4x` playback speed, per-clip mute and fade-in), timed redactions, backdrop framing, still-frame extraction, export presets (`mp4-original`, `mp4-pr-10mb`, `gif-compact`), and composited effects (smoothed cursor, click ripples, auto/manual zoom blocks, spotlight, vector callouts, and keystroke overlays) on both macOS (Metal/CoreImage) and Windows (FFmpeg zoom + RGBA overlay pipeline).
- **Dev & Agent Integrations**: Local controlled `snap` CLI over `0600` Unix socket / user-scoped Windows named pipe (`bun run snap status|capture|ocr|list|get|open|pin`), strictly opt-in `execFile` post-export hooks, guarded `snap://` URL scheme (`capture`, `ocr`, `open`, `pin`, `settings`), and a local zero-dependency read-only MCP server (`bun run mcp`) for inspecting and searching the capture library from AI agents.

## Requirements

- [Bun](https://bun.sh) (CI uses `1.4.2`)
- **macOS**: macOS 13+ (Ventura or later) + Xcode Command Line Tools / Swift 6.0+ (for `native/macos/SnapHelper`)
- **Windows**: Windows 10/11 (PowerShell 5.1 built-in for window snapping, WinRT OCR, and file clipboard) + optional `ffmpeg` / `ffprobe` pair in `PATH` (or `SNAP_FFMPEG_PATH` + `SNAP_FFPROBE_PATH` / `apps/desktop/resources/bin/`) for screen recording and Video Studio export

## Getting Started

### macOS

```bash
bun install
bun run helper:build
bun run desktop:dev
```

- `bun run helper:build` compiles `native/macos/SnapHelper` into `apps/desktop/resources/bin/snap-helper`.
- `bun run desktop:app` builds the helper, bundles the app, and packages standalone `apps/desktop/dist/snap.app` (signs with `Snap Local Dev` keychain certificate or `SNAP_CODESIGN_IDENTITY` so macOS TCC permissions persist across rebuilds, falling back to ad-hoc `-`).

### Windows

```bash
bun install
bun run desktop:dev
```

- `bun run desktop:win` builds and packages a portable Windows bundle at `apps/desktop/dist/snap-win32-<arch>/snap.exe` (automatically bundles `ffmpeg.exe` / `ffprobe.exe` if present in `apps/desktop/resources/bin/` or `SNAP_FFMPEG_PATH`).

### Design Workbench

```bash
bun run design:dev
```

### CLI & Local Read-Only MCP Server

```bash
bun run snap status
bun run snap list --limit 10 --json
bun run mcp    # stdio JSON-RPC 2.0 read-only MCP server
```

## Default Shortcuts

| Shortcut          | Action                                     |
| ----------------- | ------------------------------------------ |
| `Control+Shift+A` | Area / window screenshot                   |
| `Control+Shift+F` | Fullscreen screenshot to clipboard         |
| `Control+Shift+O` | Area OCR                                   |
| `Control+Shift+S` | Scrolling long screenshot                  |
| `Control+Shift+R` | Repeat last capture region                 |
| `Control+Shift+V` | Start / stop screen recording              |
| `Control+Shift+P` | Pin image from clipboard                   |
| `Control+Shift+K` | Pause / resume recording (while recording) |
| `Control+Shift+M` | Mark highlight (while recording)           |
| `Control+Shift+X` | Discard recording (while recording)        |
| `Control+Shift+H` | Show / hide all floating pins              |
| `Control+Shift+T` | Toggle click-through on active pin         |
| `Control+Shift+L` | Open Studio & capture library              |

## Repository Layout

- `apps/desktop` — Electron main, preload, and React renderer (`@snap/desktop`), with platform bridges under `src/main/platform/`, integrations under `src/main/integrations/`, and recording backends under `src/main/recording/`
- `packages/cli` — Zero-dependency local `snap` CLI client and read-only stdio MCP server (`@snap/cli`)
- `packages/core` — OS-agnostic domain models, geometry, history, privacy detection, table OCR, 2D scroll stitching, integrations contracts, and video timeline/effects evaluation (`@snap/core`)
- `packages/design` — Design system tokens, `@base-ui/react` / shadcn primitives, and workbench (`@snap/design`, see `packages/design/DESIGN.md`)
- `native/macos/SnapHelper` — Native macOS Swift CLI (`snap-helper`) for ScreenCaptureKit recording, AX sub-control snapping, Vision OCR/QR, audio mixing, VideoToolbox/GIF transcoding, and recovery
- `scripts/` — Native helper build, macOS `.app` and Windows portable packaging, commit-message and secret checks

## Verification & Conventions

```bash
bun run check
swift test --package-path native/macos/SnapHelper   # macOS only
```

- `bun run check` runs `fmt:check` (`oxfmt`), `lint` (`oxlint`), `typecheck`, `secrets:check`, and `bun test` (CI runs on both `ubuntu-latest` and `windows-latest`, plus `macos-latest` for Swift helper tests).
- Use `bun run fmt` and `bun run lint:fix` to auto-format and fix lint issues.
- Commit messages follow Conventional Commits (enforced locally via `.githooks/commit-msg` and in CI).
