import AppKit
import Foundation

public enum ClipboardFileError: LocalizedError {
  case fileNotFound(String)
  case writeFailed(String)

  public var errorDescription: String? {
    switch self {
    case let .fileNotFound(path):
      return "File not found: \(path)"
    case let .writeFailed(path):
      return "Failed to write file URL to pasteboard: \(path)"
    }
  }
}

public enum ClipboardFileCommand {
  /// Validates file existence and writes ONLY `[NSURL(fileURLWithPath:)]` to NSPasteboard.
  /// Strictly does NOT write `public.utf8-plain-text` (`NSPasteboard.PasteboardType.string`).
  public static func writeFile(
    _ filePath: String,
    to pasteboard: NSPasteboard = .general
  ) throws -> ClipboardFileResponsePayload {
    let url = URL(fileURLWithPath: filePath).standardizedFileURL
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else {
      throw ClipboardFileError.fileNotFound(filePath)
    }

    pasteboard.clearContents()
    let nsUrl = NSURL(fileURLWithPath: url.path)
    guard pasteboard.writeObjects([nsUrl]) else {
      throw ClipboardFileError.writeFailed(url.path)
    }

    return ClipboardFileResponsePayload(ok: true)
  }
}
