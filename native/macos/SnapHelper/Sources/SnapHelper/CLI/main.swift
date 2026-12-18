import AppKit
import Darwin
import Foundation
import SnapHelperCore

// Ignore SIGPIPE so OrphanGuard can finish emergency fMP4 flushes when Electron exits and closes pipes.
signal(SIGPIPE, SIG_IGN)

private func usageAndExit() -> Never {
  ThreadSafeIO.shared.writeStderr(
    """
    Usage: snap-helper <command> [args]
      windows [--exclude-pid <pid>] [--window-id <id>]
      capture-displays [--display-ids <id1,id2,...>]
      capture-region --display-id <id> --x <double> --y <double> --width <double> --height <double>
      ax-element --x <double> --y <double> --pid <pid>
      ocr <imagePath>
      devices
      permissions
      clipboard-file <filePath>
      record --config-file <jsonPath>
      recover <damagedPath> <outputPath> <posterPath>
      transcode --config-file <jsonPath>
      extract-frame <videoPath> <timeMs> <outputPngPath>
      timeline-preview <videoPath> [--frames <n>] [--peaks <n>] [--thumb-width <px>]
    """
  )
  exit(1)
}

private func parseConfigFileArg(_ args: [String]) -> String? {
  var idx = 0
  while idx < args.count {
    if args[idx] == "--config-file", idx + 1 < args.count {
      return args[idx + 1]
    }
    idx += 1
  }
  return nil
}

private func runAsyncMain(_ work: @escaping () async -> Int32) -> Never {
  let semaphore = DispatchSemaphore(value: 0)
  var exitCode: Int32 = 0
  Task {
    exitCode = await work()
    semaphore.signal()
  }
  semaphore.wait()
  exit(exitCode)
}

let cliArgs = Array(CommandLine.arguments.dropFirst())
guard let command = cliArgs.first else {
  usageAndExit()
}
let subArgs = Array(cliArgs.dropFirst())

switch command {
case "windows":
  let windows: [WindowTargetPayload]
  if subArgs.contains("--window-id") {
    guard let windowId = WindowsCommand.parseWindowId(args: subArgs), windowId > 0 else {
      ThreadSafeIO.shared.writeStderr("Invalid --window-id argument")
      exit(1)
    }
    windows = WindowsCommand.findWindow(windowId: windowId).map { [$0] } ?? []
  } else {
    let excludePid = WindowsCommand.parseExcludePid(args: subArgs)
    windows = WindowsCommand.listWindows(excludePid: excludePid)
  }
  do {
    try ThreadSafeIO.shared.emitJSON(windows)
  } catch {
    ThreadSafeIO.shared.writeStderr("Failed to encode windows JSON: \(error.localizedDescription)")
    exit(1)
  }

case "capture-displays":
  let requestedIds = CaptureScreenCommand.parseDisplayIds(args: subArgs)
  runAsyncMain {
    do {
      let packets = try await CaptureScreenCommand.captureDisplays(requestedIds: requestedIds)
      let payload = CaptureScreenCommand.encodeStream(packets)
      try FileHandle.standardOutput.write(contentsOf: payload)
      return 0
    } catch {
      ThreadSafeIO.shared.writeStderr(error.localizedDescription)
      return 1
    }
  }

case "capture-region":
  guard let regionArgs = CaptureScreenCommand.parseRegionArgs(args: subArgs) else {
    ThreadSafeIO.shared.writeStderr(
      "Usage: snap-helper capture-region --display-id <id> --x <double> --y <double> --width <double> --height <double>"
    )
    exit(1)
  }
  runAsyncMain {
    do {
      let packet = try await CaptureScreenCommand.captureRegion(regionArgs)
      let payload = CaptureScreenCommand.encodeStream([packet])
      try FileHandle.standardOutput.write(contentsOf: payload)
      return 0
    } catch {
      ThreadSafeIO.shared.writeStderr(error.localizedDescription)
      return 1
    }
  }

case "ax-element":
  guard let parsed = AxElementCommand.parseArgs(subArgs) else {
    ThreadSafeIO.shared.writeStderr("Usage: snap-helper ax-element --x <double> --y <double> --pid <pid>")
    exit(1)
  }
  let result = AxElementCommand.hitTest(x: parsed.x, y: parsed.y, pid: parsed.pid)
  do {
    try ThreadSafeIO.shared.emitJSON(result)
  } catch {
    ThreadSafeIO.shared.writeStderr("Failed to encode ax-element JSON: \(error.localizedDescription)")
    exit(1)
  }

case "ocr":
  guard let imagePath = subArgs.first else {
    ThreadSafeIO.shared.writeStderr("Usage: snap-helper ocr <imagePath>")
    exit(1)
  }
  do {
    let result = try OcrCommand.recognize(imagePath: imagePath)
    try ThreadSafeIO.shared.emitJSON(result)
  } catch {
    ThreadSafeIO.shared.writeStderr(error.localizedDescription)
    exit(1)
  }

case "devices":
  let devices = DevicesCommand.listDevices()
  do {
    try ThreadSafeIO.shared.emitJSON(devices)
  } catch {
    ThreadSafeIO.shared.writeStderr("Failed to encode devices JSON: \(error.localizedDescription)")
    exit(1)
  }

case "permissions":
  let permissions = PermissionsCommand.query()
  do {
    try ThreadSafeIO.shared.emitJSON(permissions)
  } catch {
    ThreadSafeIO.shared.writeStderr("Failed to encode permissions JSON: \(error.localizedDescription)")
    exit(1)
  }

case "clipboard-file":
  guard let filePath = subArgs.first else {
    ThreadSafeIO.shared.writeStderr("Usage: snap-helper clipboard-file <filePath>")
    exit(1)
  }
  do {
    let result = try ClipboardFileCommand.writeFile(filePath)
    try ThreadSafeIO.shared.emitJSON(result)
  } catch {
    ThreadSafeIO.shared.writeStderr(error.localizedDescription)
    exit(1)
  }

case "record":
  guard let configPath = parseConfigFileArg(subArgs) else {
    ThreadSafeIO.shared.writeStderr("Usage: snap-helper record --config-file <jsonPath>")
    exit(1)
  }
  let configData: Data
  let config: RecordHelperConfig
  do {
    configData = try Data(contentsOf: URL(fileURLWithPath: configPath))
    config = try JSONDecoder().decode(RecordHelperConfig.self, from: configData)
  } catch {
    ThreadSafeIO.shared.emitNDJSON(
      RecordEventPayload.error(code: "invalid-config", message: error.localizedDescription)
    )
    exit(1)
  }

  // Pump main RunLoop so NSWorkspace.activeSpaceDidChangeNotification is delivered reliably.
  _ = NSWorkspace.shared
  let controller = RecordingSessionController(config: config)
  controller.start {
    CFRunLoopStop(CFRunLoopGetMain())
  }
  CFRunLoopRun()
  exit(controller.finalExitCode)

case "recover":
  guard subArgs.count >= 3 else {
    ThreadSafeIO.shared.writeStderr("Usage: snap-helper recover <damagedPath> <outputPath> <posterPath>")
    exit(1)
  }
  let damagedPath = subArgs[0]
  let outputPath = subArgs[1]
  let posterPath = subArgs[2]
  runAsyncMain {
    let result = await RecoverCommand.recover(
      damagedPath: damagedPath,
      outputPath: outputPath,
      posterPath: posterPath
    )
    do {
      try ThreadSafeIO.shared.emitJSON(result)
      return 0
    } catch {
      ThreadSafeIO.shared.writeStderr("Failed to encode recover JSON: \(error.localizedDescription)")
      return 1
    }
  }

case "transcode":
  guard let configPath = parseConfigFileArg(subArgs) else {
    ThreadSafeIO.shared.writeStderr("Usage: snap-helper transcode --config-file <jsonPath>")
    exit(1)
  }
  let config: TranscodeHelperConfig
  do {
    let data = try Data(contentsOf: URL(fileURLWithPath: configPath))
    config = try JSONDecoder().decode(TranscodeHelperConfig.self, from: data)
  } catch {
    ThreadSafeIO.shared.emitNDJSON(
      TranscodeEventPayload.error(code: "invalid-config", message: error.localizedDescription)
    )
    exit(1)
  }

  runAsyncMain {
    do {
      let summary = try await TranscodeCommand.run(config: config) { progress, stage in
        ThreadSafeIO.shared.emitNDJSON(TranscodeEventPayload.progress(progress, stage: stage))
      }
      ThreadSafeIO.shared.emitNDJSON(
        TranscodeEventPayload.done(
          outputPath: summary.outputPath,
          posterPath: summary.posterPath,
          durationMs: summary.durationMs,
          width: summary.width,
          height: summary.height,
          sizeBytes: summary.sizeBytes,
          format: summary.format
        )
      )
      return 0
    } catch {
      ThreadSafeIO.shared.emitNDJSON(
        TranscodeEventPayload.error(code: "transcode-failed", message: error.localizedDescription)
      )
      return 1
    }
  }

case "extract-frame":
  guard subArgs.count >= 3, let timeMs = Double(subArgs[1]) else {
    ThreadSafeIO.shared.writeStderr("Usage: snap-helper extract-frame <videoPath> <timeMs> <outputPngPath>")
    exit(1)
  }
  let videoPath = subArgs[0]
  let outputPngPath = subArgs[2]
  runAsyncMain {
    do {
      let result = try await ExtractFrameCommand.extractFrame(
        videoPath: videoPath,
        timeMs: timeMs,
        outputPngPath: outputPngPath
      )
      try ThreadSafeIO.shared.emitJSON(result)
      return 0
    } catch {
      ThreadSafeIO.shared.writeStderr(error.localizedDescription)
      return 1
    }
  }

case "timeline-preview":
  guard let videoPath = subArgs.first else {
    ThreadSafeIO.shared.writeStderr("Usage: snap-helper timeline-preview <videoPath> [--frames <n>] [--peaks <n>] [--thumb-width <px>]")
    exit(1)
  }
  var frameCount = 12
  var peakCount = 80
  var thumbWidth = 180
  var idx = 1
  while idx < subArgs.count {
    let flag = subArgs[idx]
    if flag == "--frames", idx + 1 < subArgs.count, let v = Int(subArgs[idx + 1]) {
      frameCount = v
      idx += 2
    } else if flag == "--peaks", idx + 1 < subArgs.count, let v = Int(subArgs[idx + 1]) {
      peakCount = v
      idx += 2
    } else if flag == "--thumb-width", idx + 1 < subArgs.count, let v = Int(subArgs[idx + 1]) {
      thumbWidth = v
      idx += 2
    } else {
      idx += 1
    }
  }
  runAsyncMain {
    do {
      let result = try await TimelinePreviewCommand.generate(
        videoPath: videoPath,
        frameCount: frameCount,
        peakCount: peakCount,
        thumbWidth: thumbWidth
      )
      try ThreadSafeIO.shared.emitJSON(result)
      return 0
    } catch {
      ThreadSafeIO.shared.writeStderr(error.localizedDescription)
      return 1
    }
  }

default:
  ThreadSafeIO.shared.writeStderr("Unknown command: \(command)")
  usageAndExit()
}
