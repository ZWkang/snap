import ApplicationServices
import AVFoundation
import CoreGraphics
import Foundation

public enum PermissionsCommand {
  public static func query() -> PermissionsResponsePayload {
    // Non-prompting preflight checks for Screen Recording, Input Monitoring, and Accessibility TCC.
    let screenStatus = CGPreflightScreenCaptureAccess() ? "granted" : "denied"
    let inputMonitoringStatus = CGPreflightListenEventAccess() ? "granted" : "denied"
    let accessibilityStatus = AXIsProcessTrusted() ? "granted" : "denied"

    // Non-prompting authorization status check for Microphone TCC.
    let micStatus: String
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      micStatus = "granted"
    case .denied:
      micStatus = "denied"
    case .notDetermined:
      micStatus = "not-determined"
    case .restricted:
      micStatus = "restricted"
    @unknown default:
      micStatus = "unknown"
    }

    let os = ProcessInfo.processInfo.operatingSystemVersion
    let versionString = "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)"

    return PermissionsResponsePayload(
      screen: screenStatus,
      microphone: micStatus,
      inputMonitoring: inputMonitoringStatus,
      accessibility: accessibilityStatus,
      macOsVersion: versionString,
      supportsSystemAudio: os.majorVersion >= 13,
      supportsNativeMicrophone: os.majorVersion >= 15
    )
  }
}
