# snap

A local-first desktop screenshot, annotation, screen recording, and video studio app for **macOS** and **Windows**, built with Electron, React, Bun, and platform-native helpers.

## Features

- **Capture & Offline OCR**: Multi-display region, hover-to-act window-snap (with Z-order cycling and magnetic guides), fullscreen, delayed countdown, repeat-last-selection, and scrolling long-screenshot capture (with external HUD tail preview); floating quick-preview chip; offline OCR (macOS Vision + QR/barcode detection / Windows WinRT `Windows.Media.Ocr`); automatic sensitive-data detection (API keys, JWTs, private keys, env secrets, emails, phones, IPv4) for fast redaction.
- **Image Studio, Library & Floating Pins**: Non-destructive vector annotations (rectangles, ellipses, lines, curved arrows, freehand/highlighter, inline WYSIWYG text with editable backgrounds, step counters, spotlight, Loupe magnifier, Cutout strip removal, Image Overlay stickers, and solid/mosaic/blur redaction with permanent burn-in), framing presets, configurable PNG/JPEG format and export scale (`Original` / `1x` / `AI 1568px`), local capture library with retention policy and batch delete/export, standalone Settings Center, and always-on-top pin windows (including clipboard pin) with OCR, save, opacity, and click-through controls.
- **Screen Recording**:
  - **macOS**: Native `ScreenCaptureKit` MP4 / GIF recording (30 or 60 fps) with system audio & microphone mixing, optional `CGEventTap` shortcut/keystroke overlay, highlight markers, and crash recovery.
  - **Windows**: `ffmpeg` (`gdigrab` + DirectShow audio) region & fullscreen fragmented MP4 / GIF recording, pause/resume segment concat, native cursor capture, highlight markers, and crash recovery (degrades gracefully if `ffmpeg` / `ffprobe` is not installed).
- **Video Studio**: Multi-clip timeline (split, `0.5x`–`4x` playback speed, per-clip mute and fade-in), timed redactions, backdrop framing, still-frame extraction, and export presets (`mp4-original`, `mp4-pr-10mb`, `gif-compact`); macOS additionally supports GPU-composited cursor smoothing, click ripples, auto/manual zoom blocks, vector callouts, and keystroke overlays.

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

- `apps/desktop` — Electron main, preload, and React renderer (`@snap/desktop`), with platform bridges under `src/main/platform/` and recording backends under `src/main/recording/`
- `packages/core` — OS-agnostic domain models, geometry, history, privacy detection, and video timeline/effects evaluation (`@snap/core`)
- `packages/design` — Design system tokens, `@base-ui/react` / shadcn primitives, and workbench (`@snap/design`, see `packages/design/DESIGN.md`)
- `native/macos/SnapHelper` — Native macOS Swift CLI (`snap-helper`) for ScreenCaptureKit recording, Vision OCR, audio mixing, VideoToolbox/GIF transcoding, and recovery
- `scripts/` — Native helper build, macOS `.app` and Windows portable packaging, commit-message and secret checks

## Verification & Conventions

```bash
bun run check
swift test --package-path native/macos/SnapHelper   # macOS only
```

- `bun run check` runs `fmt:check` (`oxfmt`), `lint` (`oxlint`), `typecheck`, `secrets:check`, and `bun test` (CI runs on both `ubuntu-latest` and `windows-latest`, plus `macos-latest` for Swift helper tests).
- Use `bun run fmt` and `bun run lint:fix` to auto-format and fix lint issues.
- Commit messages follow Conventional Commits (enforced locally via `.githooks/commit-msg` and in CI).
