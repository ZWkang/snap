import CoreAudio
import Foundation

/// Read-only CoreAudio device enumeration.
/// NEVER opens an audio unit, AVCaptureDevice, or input stream (prevents AirPods HFP
/// quality drop and macOS orange microphone indicator during pre-record selection).
public enum DevicesCommand {
  public static func listDevices() -> AudioDevicesResponsePayload {
    let deviceIds = readAllDeviceIds()
    let defaultInputId = readDefaultDeviceId(selector: kAudioHardwarePropertyDefaultInputDevice)
    let defaultOutputId = readDefaultDeviceId(selector: kAudioHardwarePropertyDefaultOutputDevice)

    var inputs: [AudioDevicePayload] = []
    var outputs: [AudioDevicePayload] = []

    for deviceId in deviceIds {
      guard isDeviceAlive(deviceId) else { continue }

      let inChannels = channelCount(deviceId: deviceId, scope: kAudioDevicePropertyScopeInput)
      let outChannels = channelCount(deviceId: deviceId, scope: kAudioDevicePropertyScopeOutput)
      if inChannels == 0 && outChannels == 0 {
        continue
      }

      let uid = readCFStringProperty(
        deviceId: deviceId,
        selector: kAudioDevicePropertyDeviceUID,
        scope: kAudioObjectPropertyScopeGlobal
      ) ?? String(deviceId)
      let name = readCFStringProperty(
        deviceId: deviceId,
        selector: kAudioObjectPropertyName,
        scope: kAudioObjectPropertyScopeGlobal
      ) ?? "Audio Device \(deviceId)"
      let transport = readUInt32Property(
        deviceId: deviceId,
        selector: kAudioDevicePropertyTransportType,
        scope: kAudioObjectPropertyScopeGlobal
      ) ?? 0
      let isBuiltIn = (transport == kAudioDeviceTransportTypeBuiltIn)

      if inChannels > 0 {
        inputs.append(
          AudioDevicePayload(
            id: uid,
            name: name,
            isDefault: deviceId == defaultInputId,
            isBuiltIn: isBuiltIn
          )
        )
      }
      if outChannels > 0 {
        outputs.append(
          AudioDevicePayload(
            id: uid,
            name: name,
            isDefault: deviceId == defaultOutputId,
            isBuiltIn: isBuiltIn
          )
        )
      }
    }

    let comparator: (AudioDevicePayload, AudioDevicePayload) -> Bool = { a, b in
      if a.isDefault != b.isDefault { return a.isDefault }
      if a.isBuiltIn != b.isBuiltIn { return a.isBuiltIn }
      return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
    }
    inputs.sort(by: comparator)
    outputs.sort(by: comparator)

    let defaultIn = inputs.first(where: { $0.isDefault })
    let defaultOut = outputs.first(where: { $0.isDefault })
    let echoRisk = (defaultIn?.isBuiltIn == true) && (defaultOut?.isBuiltIn == true)

    return AudioDevicesResponsePayload(inputs: inputs, outputs: outputs, echoRisk: echoRisk)
  }

  private static func readAllDeviceIds() -> [AudioDeviceID] {
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDevices,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var dataSize: UInt32 = 0
    let sizeStatus = AudioObjectGetPropertyDataSize(
      AudioObjectID(kAudioObjectSystemObject),
      &address,
      0,
      nil,
      &dataSize
    )
    guard sizeStatus == noErr, dataSize > 0 else { return [] }

    let count = Int(dataSize) / MemoryLayout<AudioDeviceID>.size
    var ids = [AudioDeviceID](repeating: 0, count: count)
    let readStatus = AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject),
      &address,
      0,
      nil,
      &dataSize,
      &ids
    )
    guard readStatus == noErr else { return [] }
    let actualCount = min(count, Int(dataSize) / MemoryLayout<AudioDeviceID>.size)
    return Array(ids.prefix(actualCount))
  }

  private static func readDefaultDeviceId(selector: AudioObjectPropertySelector) -> AudioDeviceID {
    var address = AudioObjectPropertyAddress(
      mSelector: selector,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var deviceId = AudioDeviceID(kAudioObjectUnknown)
    var dataSize = UInt32(MemoryLayout<AudioDeviceID>.size)
    let status = AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject),
      &address,
      0,
      nil,
      &dataSize,
      &deviceId
    )
    return status == noErr ? deviceId : AudioDeviceID(kAudioObjectUnknown)
  }

  private static func isDeviceAlive(_ deviceId: AudioDeviceID) -> Bool {
    guard let alive = readUInt32Property(
      deviceId: deviceId,
      selector: kAudioDevicePropertyDeviceIsAlive,
      scope: kAudioObjectPropertyScopeGlobal
    ) else {
      return true
    }
    return alive != 0
  }

  private static func channelCount(
    deviceId: AudioDeviceID,
    scope: AudioObjectPropertyScope
  ) -> Int {
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyStreamConfiguration,
      mScope: scope,
      mElement: kAudioObjectPropertyElementMain
    )
    var dataSize: UInt32 = 0
    let sizeStatus = AudioObjectGetPropertyDataSize(deviceId, &address, 0, nil, &dataSize)
    guard sizeStatus == noErr, dataSize >= UInt32(MemoryLayout<AudioBufferList>.size) else {
      return 0
    }

    let allocatedBytes = Int(dataSize)
    let rawPtr = UnsafeMutableRawPointer.allocate(
      byteCount: allocatedBytes,
      alignment: MemoryLayout<AudioBufferList>.alignment
    )
    rawPtr.initializeMemory(as: UInt8.self, repeating: 0, count: allocatedBytes)
    defer { rawPtr.deallocate() }

    let readStatus = AudioObjectGetPropertyData(deviceId, &address, 0, nil, &dataSize, rawPtr)
    guard readStatus == noErr,
          dataSize >= UInt32(MemoryLayout<AudioBufferList>.size),
          Int(dataSize) <= allocatedBytes
    else {
      return 0
    }

    let bufferListPtr = rawPtr.assumingMemoryBound(to: AudioBufferList.self)
    let declaredBuffers = Int(bufferListPtr.pointee.mNumberBuffers)
    let headerSize = MemoryLayout<AudioBufferList>.offset(of: \.mBuffers) ?? MemoryLayout<UInt32>.size
    let maxBuffers = max(0, (Int(dataSize) - headerSize) / MemoryLayout<AudioBuffer>.stride)
    guard declaredBuffers >= 0, declaredBuffers <= maxBuffers else { return 0 }

    let buffers = UnsafeMutableAudioBufferListPointer(bufferListPtr)
    var total = 0
    for buffer in buffers {
      total += Int(buffer.mNumberChannels)
    }
    return total
  }

  private static func readUInt32Property(
    deviceId: AudioDeviceID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope
  ) -> UInt32? {
    var address = AudioObjectPropertyAddress(
      mSelector: selector,
      mScope: scope,
      mElement: kAudioObjectPropertyElementMain
    )
    var value: UInt32 = 0
    var dataSize = UInt32(MemoryLayout<UInt32>.size)
    let status = AudioObjectGetPropertyData(deviceId, &address, 0, nil, &dataSize, &value)
    return status == noErr ? value : nil
  }

  private static func readCFStringProperty(
    deviceId: AudioDeviceID,
    selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope
  ) -> String? {
    var address = AudioObjectPropertyAddress(
      mSelector: selector,
      mScope: scope,
      mElement: kAudioObjectPropertyElementMain
    )
    var unmanagedString: Unmanaged<CFString>?
    var dataSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let status = AudioObjectGetPropertyData(deviceId, &address, 0, nil, &dataSize, &unmanagedString)
    guard status == noErr, let cfString = unmanagedString?.takeRetainedValue() else {
      return nil
    }
    return cfString as String
  }
}
