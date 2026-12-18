import AppKit
import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import SnapHelperCore

final class SnapHelperTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("snap-helper-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  // MARK: - 1. ISO BMFF Scanner Tests (Normal, Truncated Tail, 64-bit largesize, Errors)

  func testIsoBmffScannerNormalAndDamagedTail() throws {
    let ftyp = makeBox(type: "ftyp", payload: Data(repeating: 0x11, count: 16))
    let moov = makeBox(type: "moov", payload: Data(repeating: 0x22, count: 40))
    let moof1 = makeBox(type: "moof", payload: Data(repeating: 0x33, count: 24))
    let mdat1 = makeBox(type: "mdat", payload: Data(repeating: 0x44, count: 64))
    let moof2 = makeBox(type: "moof", payload: Data(repeating: 0x55, count: 24))
    let mdat2 = makeBox64(type: "mdat", payload: Data(repeating: 0x66, count: 80))

    var validData = Data()
    validData.append(ftyp)
    validData.append(moov)
    validData.append(moof1)
    validData.append(mdat1)
    validData.append(moof2)
    validData.append(mdat2)

    let validURL = tempDir.appendingPathComponent("valid-fmp4.mp4")
    try validData.write(to: validURL)

    let cleanScan = try IsoBmffScanner.scan(fileURL: validURL)
    XCTAssertTrue(cleanScan.recoverable)
    XCTAssertTrue(cleanScan.hasFtyp)
    XCTAssertTrue(cleanScan.hasMoov)
    XCTAssertEqual(cleanScan.completeFragmentCount, 2)
    XCTAssertEqual(cleanScan.lastValidEnd, UInt64(validData.count))
    XCTAssertEqual(cleanScan.truncatedTailBytes, 0)
    XCTAssertTrue(cleanScan.boxes.last?.isExtended64 == true)

    // Append a 3rd moof + truncated mdat (claims 1000 bytes, only 40 bytes present)
    var damagedData = validData
    damagedData.append(makeBox(type: "moof", payload: Data(repeating: 0x77, count: 20)))
    var partialMdat = Data()
    appendUInt32BE(&partialMdat, 1000)
    partialMdat.append(contentsOf: "mdat".utf8)
    partialMdat.append(Data(repeating: 0x88, count: 40))
    damagedData.append(partialMdat)

    let damagedURL = tempDir.appendingPathComponent("damaged-fmp4.mp4")
    try damagedData.write(to: damagedURL)

    let damagedScan = try IsoBmffScanner.scan(fileURL: damagedURL)
    XCTAssertTrue(damagedScan.recoverable)
    XCTAssertEqual(damagedScan.completeFragmentCount, 2)
    XCTAssertEqual(damagedScan.lastValidEnd, UInt64(validData.count))
    XCTAssertEqual(damagedScan.truncatedTailBytes, UInt64(damagedData.count - validData.count))
  }

  func testIsoBmffScannerUnrecoverableCases() throws {
    // Case A: Crash before first complete fragment
    var noFragData = Data()
    noFragData.append(makeBox(type: "ftyp", payload: Data(repeating: 0x01, count: 16)))
    noFragData.append(makeBox(type: "moov", payload: Data(repeating: 0x02, count: 24)))
    noFragData.append(makeBox(type: "moof", payload: Data(repeating: 0x03, count: 16)))
    // Truncated mdat
    var partial = Data()
    appendUInt32BE(&partial, 500)
    partial.append(contentsOf: "mdat".utf8)
    partial.append(Data(repeating: 0x04, count: 10))
    noFragData.append(partial)

    let noFragURL = tempDir.appendingPathComponent("no-frag.mp4")
    try noFragData.write(to: noFragURL)
    let noFragScan = try IsoBmffScanner.scan(fileURL: noFragURL)
    XCTAssertFalse(noFragScan.recoverable)
    XCTAssertEqual(noFragScan.reason, "no-complete-fragment")

    // Case B: Missing moov
    let missingMoovURL = tempDir.appendingPathComponent("missing-moov.mp4")
    try makeBox(type: "ftyp", payload: Data(repeating: 0x01, count: 12)).write(to: missingMoovURL)
    let missingMoovScan = try IsoBmffScanner.scan(fileURL: missingMoovURL)
    XCTAssertFalse(missingMoovScan.recoverable)
    XCTAssertEqual(missingMoovScan.reason, "missing-moov")

    // Case C: Missing ftyp
    let garbageURL = tempDir.appendingPathComponent("garbage.mp4")
    try Data(repeating: 0xFF, count: 64).write(to: garbageURL)
    let garbageScan = try IsoBmffScanner.scan(fileURL: garbageURL)
    XCTAssertFalse(garbageScan.recoverable)
    XCTAssertEqual(garbageScan.reason, "missing-ftyp")
  }

  // MARK: - 2. Geometry, Bitrate, and Kept-Segments Math Tests

  func testEvenPhysicalSizeAlignment() {
    let oddRetina = EncodingMath.evenPhysicalSize(logicalWidth: 301, logicalHeight: 201, scaleFactor: 2.0)
    XCTAssertEqual(oddRetina.width % 2, 0)
    XCTAssertEqual(oddRetina.height % 2, 0)
    XCTAssertEqual(oddRetina, EvenSize(width: 602, height: 402))

    let odd1x = EncodingMath.evenPhysicalSize(logicalWidth: 1921, logicalHeight: 1081, scaleFactor: 1.0)
    XCTAssertEqual(odd1x.width % 2, 0)
    XCTAssertEqual(odd1x.height % 2, 0)
    XCTAssertLessThanOrEqual(odd1x.width, 3840)

    let tiny = EncodingMath.evenPhysicalSize(logicalWidth: 3, logicalHeight: 5, scaleFactor: 1.0)
    XCTAssertEqual(tiny, EvenSize(width: 16, height: 16))

    let fiveK = EncodingMath.evenPhysicalSize(
      logicalWidth: 2560,
      logicalHeight: 1440,
      scaleFactor: 2.0,
      maxWidth: 3840,
      maxHeight: 2160
    )
    XCTAssertEqual(fiveK, EvenSize(width: 3840, height: 2160))
  }

  func testAdaptiveAndPrBitrateCalculations() {
    let small = EncodingMath.adaptiveVideoBitrate(width: 640, height: 480, fps: 30)
    XCTAssertGreaterThanOrEqual(small, 2_000_000)
    XCTAssertLessThanOrEqual(small, 14_000_000)

    let hd30 = EncodingMath.adaptiveVideoBitrate(width: 1920, height: 1080, fps: 30)
    let hd60 = EncodingMath.adaptiveVideoBitrate(width: 1920, height: 1080, fps: 60)
    XCTAssertGreaterThan(hd60, hd30)
    XCTAssertLessThanOrEqual(hd60, 14_000_000)

    let uhd60 = EncodingMath.adaptiveVideoBitrate(width: 3840, height: 2160, fps: 60)
    XCTAssertEqual(uhd60, 14_000_000)

    let prPlan = EncodingMath.computePrBitratePlan(
      sourceWidth: 1920,
      sourceHeight: 1080,
      durationSec: 60.0,
      includeAudio: true
    )
    XCTAssertEqual(prPlan.targetBudgetBytes, 9_200_000)
    let projectedBytes = Double(prPlan.videoBitrate + prPlan.audioBitrate) * 60.0 / 8.0
    XCTAssertLessThanOrEqual(projectedBytes, Double(prPlan.targetBudgetBytes) + 1024.0)
    XCTAssertEqual(prPlan.outputSize.width % 2, 0)
    XCTAssertEqual(prPlan.outputSize.height % 2, 0)
  }

  func testComputeKeptSegmentsMergingAndClamping() {
    let kept = EncodingMath.computeKeptSegments(
      durationMs: 10_000,
      trim: TimeRangeMs(startMs: 1_000, endMs: 9_000),
      cutSegments: [
        TimeRangeMs(id: "c2", startMs: 4_000, endMs: 6_000),
        TimeRangeMs(id: "c1", startMs: 3_000, endMs: 4_500), // overlaps c2 -> merged [3000, 6000]
        TimeRangeMs(id: "c3", startMs: 8_500, endMs: 12_000), // extends past trimEnd -> clamped [8500, 9000]
      ]
    )
    XCTAssertEqual(kept.count, 2)
    XCTAssertEqual(kept[0].startMs, 1_000, accuracy: 0.01)
    XCTAssertEqual(kept[0].endMs, 3_000, accuracy: 0.01)
    XCTAssertEqual(kept[1].startMs, 6_000, accuracy: 0.01)
    XCTAssertEqual(kept[1].endMs, 8_500, accuracy: 0.01)

    let empty = EncodingMath.computeKeptSegments(
      durationMs: 5_000,
      trim: TimeRangeMs(startMs: 1_000, endMs: 4_000),
      cutSegments: [TimeRangeMs(startMs: 0, endMs: 5_000)]
    )
    XCTAssertTrue(empty.isEmpty)

    // Round-15 P1-11: Explicit empty `clips: []` MUST resolve to [] (causing TranscodeError.emptyTimeline)
    // and NEVER fall back to full uncut source video via EncodingMath.computeKeptSegments.
    let explicitEmptyConfig = TranscodeHelperConfig(
      inputPath: "/tmp/in.mp4",
      outputPath: "/tmp/out.mp4",
      format: .mp4Original,
      clips: []
    )
    XCTAssertTrue(
      TranscodeCommand.resolveClips(config: explicitEmptyConfig, totalDurationMs: 2_000).isEmpty
    )

    let fullyCutV1Config = TranscodeHelperConfig(
      inputPath: "/tmp/in.mp4",
      outputPath: "/tmp/out.mp4",
      format: .mp4Original,
      trim: TimeRangeMs(startMs: 0, endMs: 2_000),
      cutSegments: [TimeRangeMs(startMs: 0, endMs: 2_000)]
    )
    XCTAssertTrue(
      TranscodeCommand.resolveClips(config: fullyCutV1Config, totalDurationMs: 2_000).isEmpty
    )

    // Round-16 P2-6: 1.0ms clips & kept segments MUST be accepted while < 1.0ms are rejected.
    let oneMsExplicitConfig = TranscodeHelperConfig(
      inputPath: "/tmp/in.mp4",
      outputPath: "/tmp/out.mp4",
      format: .mp4Original,
      clips: [
        TranscodeClipSpec(
          id: "c1",
          sourceStartMs: 1_001,
          sourceEndMs: 1_002,
          speed: 1.0,
          mute: false,
          transitionIn: nil
        )
      ]
    )
    XCTAssertEqual(
      TranscodeCommand.resolveClips(config: oneMsExplicitConfig, totalDurationMs: 2_000).count,
      1
    )

    let subMsExplicitConfig = TranscodeHelperConfig(
      inputPath: "/tmp/in.mp4",
      outputPath: "/tmp/out.mp4",
      format: .mp4Original,
      clips: [
        TranscodeClipSpec(
          id: "c-sub",
          sourceStartMs: 0,
          sourceEndMs: 0.999,
          speed: 1.0,
          mute: false,
          transitionIn: nil
        )
      ]
    )
    XCTAssertTrue(
      TranscodeCommand.resolveClips(config: subMsExplicitConfig, totalDurationMs: 2_000).isEmpty
    )

    XCTAssertEqual(
      EncodingMath.computeKeptSegments(
        durationMs: 1.0,
        trim: TimeRangeMs(startMs: 0, endMs: 1.0),
        cutSegments: nil
      ).count,
      1
    )
    XCTAssertTrue(
      EncodingMath.computeKeptSegments(
        durationMs: 0.999,
        trim: TimeRangeMs(startMs: 0, endMs: 0.999),
        cutSegments: nil
      ).isEmpty
    )
  }

  // MARK: - 3. Pure Swift Differential GIF89a Encoder Tests

  func testDifferentialGifEncodingStaticMergeDirtyRectAndImageIODecode() throws {
    let width = 160
    let height = 120

    // Frame 0: colorful gradient background (> 256 unique RGB colors to exercise Median-Cut + LZW > 9 bits)
    let baseFrame = makeGradientRGBA(width: width, height: height)
    // Frame 1 & 2: identical static copies -> should merge into Frame 0
    // Frame 3: change ONLY a 20x16 patch at (40, 30)
    var deltaFrame = baseFrame
    paintRect(
      &deltaFrame,
      canvasWidth: width,
      left: 40,
      top: 30,
      rectW: 20,
      rectH: 16,
      r: 250,
      g: 40,
      b: 40
    )

    let output = try GifEncoder.encode(
      width: width,
      height: height,
      frames: [
        GifFrameInput(rgba: baseFrame, durationCs: 10),
        GifFrameInput(rgba: baseFrame, durationCs: 10),
        GifFrameInput(rgba: baseFrame, durationCs: 10),
        GifFrameInput(rgba: deltaFrame, durationCs: 10),
      ],
      diffThreshold: 0
    )

    // Verify GIF89a header, NETSCAPE2.0 loop extension, and 0x3B trailer
    XCTAssertEqual(String(data: output.data.prefix(6), encoding: .ascii), "GIF89a")
    XCTAssertNotNil(output.data.range(of: Data("NETSCAPE2.0".utf8)))
    XCTAssertEqual(output.data.last, 0x3B)

    // Verify static merging and tight sub-frame dirty rect
    XCTAssertEqual(output.stats.inputFrameCount, 4)
    XCTAssertEqual(output.stats.emittedFrameCount, 2)
    XCTAssertEqual(output.stats.mergedStaticFrames, 2)
    XCTAssertEqual(output.stats.totalDurationCs, 40)
    XCTAssertEqual(output.stats.dirtyRects.count, 2)
    XCTAssertEqual(output.stats.dirtyRects[0], GifDirtyRect(left: 0, top: 0, width: width, height: height))
    XCTAssertEqual(output.stats.dirtyRects[1], GifDirtyRect(left: 40, top: 30, width: 20, height: 16))

    // Verify compact size compared to full-frame replacement
    var fullChangeFrame = makeGradientRGBA(width: width, height: height, phaseShift: 80)
    paintRect(&fullChangeFrame, canvasWidth: width, left: 0, top: 0, rectW: 10, rectH: 10, r: 0, g: 255, b: 0)
    let fullChangeOutput = try GifEncoder.encode(
      width: width,
      height: height,
      frames: [
        GifFrameInput(rgba: baseFrame, durationCs: 10),
        GifFrameInput(rgba: fullChangeFrame, durationCs: 10),
      ],
      diffThreshold: 0
    )
    XCTAssertLessThan(output.data.count, fullChangeOutput.data.count)

    // Real Apple ImageIO decode validation (proves LZW bit-packing and headers are 100% compliant)
    guard let imageSource = CGImageSourceCreateWithData(output.data as CFData, nil) else {
      XCTFail("CGImageSource failed to open encoded GIF89a data")
      return
    }
    XCTAssertEqual(CGImageSourceGetCount(imageSource), 2)
    for idx in 0..<2 {
      guard let decoded = CGImageSourceCreateImageAtIndex(imageSource, idx, nil) else {
        XCTFail("CGImageSource failed to decode GIF frame \(idx)")
        return
      }
      XCTAssertEqual(decoded.width, width)
      XCTAssertEqual(decoded.height, height)
    }
  }

  // MARK: - 4. Offline Real 1.5s 8-bit H.264 BT.709 + AAC MP4 End-to-End Loop

  func testOfflineEndToEndMp4TranscodeExtractFrameAndRecover() async throws {
    let sourceURL = tempDir.appendingPathComponent("synthetic-source-fmp4.mp4")
    try await generateSyntheticFragmentedMp4(
      at: sourceURL,
      width: 320,
      height: 180,
      fps: 30,
      durationSeconds: 1.5
    )

    // Verify generated fMP4 has valid ISO BMFF fragments + BT.709 H.264 + AAC tracks
    let srcScan = try IsoBmffScanner.scan(fileURL: sourceURL)
    XCTAssertTrue(srcScan.recoverable)
    XCTAssertGreaterThanOrEqual(srcScan.completeFragmentCount, 2)

    let srcAsset = AVURLAsset(url: sourceURL)
    let srcVideoTracks = try await srcAsset.loadTracks(withMediaType: .video)
    let srcAudioTracks = try await srcAsset.loadTracks(withMediaType: .audio)
    XCTAssertEqual(srcVideoTracks.count, 1)
    XCTAssertEqual(srcAudioTracks.count, 1)

    // (A) Test extract-frame at 250ms (RED segment) & 1250ms (BLUE segment)
    let redPngURL = tempDir.appendingPathComponent("frame-red.png")
    let redFrameRes = try await ExtractFrameCommand.extractFrame(
      videoPath: sourceURL.path,
      timeMs: 250,
      outputPngPath: redPngURL.path
    )
    XCTAssertTrue(redFrameRes.ok)
    XCTAssertEqual(redFrameRes.width, 320)
    XCTAssertEqual(redFrameRes.height, 180)
    let redPixel = try sampleCenterRGB(pngURL: redPngURL)
    XCTAssertGreaterThan(redPixel.r, 180)
    XCTAssertLessThan(redPixel.g, 80)
    XCTAssertLessThan(redPixel.b, 80)

    let bluePngURL = tempDir.appendingPathComponent("frame-blue.png")
    let blueFrameRes = try await ExtractFrameCommand.extractFrame(
      videoPath: sourceURL.path,
      timeMs: 1250,
      outputPngPath: bluePngURL.path
    )
    XCTAssertTrue(blueFrameRes.ok)
    let bluePixel = try sampleCenterRGB(pngURL: bluePngURL)
    XCTAssertGreaterThan(bluePixel.b, 180)
    XCTAssertLessThan(bluePixel.r, 80)

    // (B) Test transcode: faststart-remux (no edits) -> verify moov before mdat
    let faststartURL = tempDir.appendingPathComponent("faststart.mp4")
    let faststartRes = try await TranscodeCommand.run(
      config: TranscodeHelperConfig(
        inputPath: sourceURL.path,
        outputPath: faststartURL.path,
        format: .faststartRemux
      ),
      onProgress: { _, _ in }
    )
    XCTAssertGreaterThan(faststartRes.sizeBytes, 0)
    let fsScan = try IsoBmffScanner.scan(fileURL: faststartURL)
    let moovIdx = fsScan.boxes.firstIndex(where: { $0.type == "moov" })
    let mdatIdx = fsScan.boxes.firstIndex(where: { $0.type == "mdat" })
    XCTAssertNotNil(moovIdx)
    XCTAssertNotNil(mdatIdx)
    if let moovIdx, let mdatIdx {
      XCTAssertLessThan(moovIdx, mdatIdx, "Fast-start MP4 must place moov before mdat")
    }

    // (C) Test transcode: Trim [100ms, 1400ms] + Cut middle GREEN [450ms, 1050ms] + MuteAudio
    // Remaining kept segments: [100..450ms] (350ms RED) + [1050..1400ms] (350ms BLUE) = ~700ms total
    let editedURL = tempDir.appendingPathComponent("edited-trim-cut-mute.mp4")
    let editedPosterURL = tempDir.appendingPathComponent("edited-poster.jpg")
    let editedRes = try await TranscodeCommand.run(
      config: TranscodeHelperConfig(
        inputPath: sourceURL.path,
        outputPath: editedURL.path,
        posterPath: editedPosterURL.path,
        format: .mp4Original,
        trim: TimeRangeMs(startMs: 100, endMs: 1400),
        cutSegments: [TimeRangeMs(id: "cut-green", startMs: 450, endMs: 1050)],
        muteAudio: true
      ),
      onProgress: { _, _ in }
    )
    XCTAssertEqual(editedRes.width, 320)
    XCTAssertEqual(editedRes.height, 180)
    XCTAssertGreaterThan(editedRes.durationMs, 550)
    XCTAssertLessThan(editedRes.durationMs, 850)
    XCTAssertTrue(FileManager.default.fileExists(atPath: editedPosterURL.path))

    let editedAsset = AVURLAsset(url: editedURL)
    let editedAudioTracks = try await editedAsset.loadTracks(withMediaType: .audio)
    XCTAssertEqual(editedAudioTracks.count, 0, "muteAudio must remove audio tracks completely")

    // Verify privacy cut physically removed GREEN segment: frame at 550ms in edited video must be BLUE!
    let postCutPngURL = tempDir.appendingPathComponent("post-cut-550ms.png")
    _ = try await ExtractFrameCommand.extractFrame(
      videoPath: editedURL.path,
      timeMs: 550,
      outputPngPath: postCutPngURL.path
    )
    let postCutPixel = try sampleCenterRGB(pngURL: postCutPngURL)
    XCTAssertGreaterThan(postCutPixel.b, 180, "Frame after cut must be BLUE, proving GREEN was physically excised")
    XCTAssertLessThan(postCutPixel.g, 80)

    // (D) Test transcode: mp4-pr-10mb with tight 512KB max budget
    let prURL = tempDir.appendingPathComponent("pr-compressed.mp4")
    let prRes = try await TranscodeCommand.run(
      config: TranscodeHelperConfig(
        inputPath: sourceURL.path,
        outputPath: prURL.path,
        format: .mp4Pr10mb,
        prMaxBytes: 512_000
      ),
      onProgress: { _, _ in }
    )
    XCTAssertGreaterThan(prRes.sizeBytes, 0)
    XCTAssertLessThan(prRes.sizeBytes, 512_000)

    // (E) Test transcode: gif-compact WITH trim excising RED intro [0..500ms] + poster privacy check
    let gifURL = tempDir.appendingPathComponent("compact.gif")
    let gifPosterURL = tempDir.appendingPathComponent("compact-gif-poster.jpg")
    let gifRes = try await TranscodeCommand.run(
      config: TranscodeHelperConfig(
        inputPath: sourceURL.path,
        outputPath: gifURL.path,
        posterPath: gifPosterURL.path,
        format: .gifCompact,
        trim: TimeRangeMs(startMs: 550, endMs: 1450),
        gifMaxWidth: 240,
        gifFps: 10
      ),
      onProgress: { _, _ in }
    )
    XCTAssertLessThanOrEqual(gifRes.width, 240)
    XCTAssertGreaterThan(gifRes.sizeBytes, 100)
    let gifData = try Data(contentsOf: gifURL)
    XCTAssertEqual(String(data: gifData.prefix(6), encoding: .ascii), "GIF89a")
    XCTAssertEqual(gifData.last, 0x3B)
    XCTAssertTrue(FileManager.default.fileExists(atPath: gifPosterURL.path))
    let gifPosterPixel = try sampleCenterRGB(pngURL: gifPosterURL)
    XCTAssertGreaterThan(gifPosterPixel.g, 180, "Trimmed GIF poster must reflect trimmed GREEN start, never raw RED intro")
    XCTAssertLessThan(gifPosterPixel.r, 80, "Trimmed GIF poster must NOT leak excised RED intro frame")

    // (F) Test recover: corrupt the tail of the real fragmented MP4 and recover cleanly!
    let damagedURL = tempDir.appendingPathComponent("crashed-tail.mp4")
    var corruptedBytes = try Data(contentsOf: sourceURL)
    // Append an incomplete trailing (moof + half mdat) simulating mid-write crash
    corruptedBytes.append(makeBox(type: "moof", payload: Data(repeating: 0xAA, count: 32)))
    var brokenMdat = Data()
    appendUInt32BE(&brokenMdat, 65536)
    brokenMdat.append(contentsOf: "mdat".utf8)
    brokenMdat.append(Data(repeating: 0xBB, count: 128))
    corruptedBytes.append(brokenMdat)
    try corruptedBytes.write(to: damagedURL)

    let recoveredURL = tempDir.appendingPathComponent("recovered.mp4")
    let recoveredPosterURL = tempDir.appendingPathComponent("recovered-poster.jpg")
    let recoverRes = await RecoverCommand.recover(
      damagedPath: damagedURL.path,
      outputPath: recoveredURL.path,
      posterPath: recoveredPosterURL.path
    )
    XCTAssertTrue(recoverRes.ok)
    XCTAssertTrue(recoverRes.recovered, "Expected recovery to succeed, reason: \(recoverRes.reason ?? "nil")")
    XCTAssertEqual(recoverRes.width, 320)
    XCTAssertEqual(recoverRes.height, 180)
    XCTAssertGreaterThan(recoverRes.durationMs ?? 0, 1000)
    XCTAssertGreaterThan(recoverRes.sizeBytes ?? 0, 0)
    XCTAssertTrue(FileManager.default.fileExists(atPath: recoveredPosterURL.path))

    let recScan = try IsoBmffScanner.scan(fileURL: recoveredURL)
    let recMoovIdx = recScan.boxes.firstIndex(where: { $0.type == "moov" })
    let recMdatIdx = recScan.boxes.firstIndex(where: { $0.type == "mdat" })
    XCTAssertNotNil(recMoovIdx)
    XCTAssertNotNil(recMdatIdx)
    if let recMoovIdx, let recMdatIdx {
      XCTAssertLessThan(recMoovIdx, recMdatIdx)
    }
  }

  // MARK: - 5. Clipboard File, Command Models, & OrphanGuard Tests

  func testClipboardFileWritesOnlyFileURLWithoutPlainText() throws {
    let dummyFile = tempDir.appendingPathComponent("clip-test.mp4")
    try Data("test-bytes".utf8).write(to: dummyFile)

    let privatePasteboard = NSPasteboard(name: NSPasteboard.Name("com.snap.test.\(UUID().uuidString)"))
    let result = try ClipboardFileCommand.writeFile(dummyFile.path, to: privatePasteboard)
    XCTAssertTrue(result.ok)

    let types = privatePasteboard.types ?? []
    XCTAssertTrue(types.contains(.fileURL))
    XCTAssertFalse(
      types.contains(.string),
      "clipboard-file must NEVER write public.utf8-plain-text to NSPasteboard"
    )
    XCTAssertFalse(
      types.contains(NSPasteboard.PasteboardType("public.utf8-plain-text")),
      "clipboard-file must NEVER write public.utf8-plain-text to NSPasteboard"
    )
  }

  func testRecordCommandsAndConfigDecoding() throws {
    let decoder = JSONDecoder()

    let pause = try decoder.decode(RecordHelperCommand.self, from: Data(#"{"type":"pause"}"#.utf8))
    XCTAssertEqual(pause, .pause)

    let mic = try decoder.decode(RecordHelperCommand.self, from: Data(#"{"type":"set-mic-muted","muted":true}"#.utf8))
    XCTAssertEqual(mic, .setMicMuted(true))

    let sys = try decoder.decode(RecordHelperCommand.self, from: Data(#"{"type":"set-sys-audio-muted","muted":false}"#.utf8))
    XCTAssertEqual(sys, .setSysAudioMuted(false))

    let excl1 = try decoder.decode(RecordHelperCommand.self, from: Data(#"{"type":"update-exclusions","windowIds":[10,20]}"#.utf8))
    XCTAssertEqual(excl1, .updateExclusions([10, 20]))

    let excl2 = try decoder.decode(RecordHelperCommand.self, from: Data(#"{"cmd":"update-exclusions","excludeWindowIds":[30]}"#.utf8))
    XCTAssertEqual(excl2, .updateExclusions([30]))

    let cfgJson = """
    {
      "sessionId": "rec-1",
      "outputPath": "/tmp/out.mp4",
      "posterPath": "/tmp/poster.jpg",
      "target": { "kind": "region", "displayId": 1, "localRect": { "x": 10, "y": 20, "width": 800, "height": 600 }, "scaleFactor": 2 },
      "excludeWindowIds": [101, 202],
      "fps": 60,
      "captureSystemAudio": true,
      "captureMicrophone": false,
      "microphoneDeviceId": null,
      "maxWidth": 3840,
      "maxHeight": 2160
    }
    """
    let cfg = try decoder.decode(RecordHelperConfig.self, from: Data(cfgJson.utf8))
    XCTAssertEqual(cfg.sessionId, "rec-1")
    XCTAssertEqual(cfg.fps, 60)
    XCTAssertEqual(cfg.excludeWindowIds, [101, 202])
  }

  func testOrphanGuardTriggersExactlyOnceOnStdinEOF() {
    final class Box: @unchecked Sendable {
      private let lock = NSLock()
      private var values: [String] = []
      func append(_ v: String) {
        lock.withLock { values.append(v) }
      }
      func snapshot() -> [String] {
        lock.withLock { values }
      }
    }

    let box = Box()
    let guardObj = OrphanGuard(parentPid: 1) { reason in
      box.append(reason)
    }
    guardObj.notifyStdinEOF()
    guardObj.notifyStdinEOF()
    XCTAssertEqual(box.snapshot(), ["stdin-eof"])
  }

  func testRecordingTimelineStatePtsMicAndExclusionsInvariants() {
    // 1. Pre-first-frame pause -> resume must NOT accumulate pause offset (P1-4b)
    var state = RecordingTimelineState(excludeWindowIds: [10])
    let prePause = state.beginPause(nowHost: 100.0, hasMicAudioActive: true)
    XCTAssertEqual(prePause.elapsedMs, 0)
    XCTAssertTrue(prePause.suspendMicHardware)
    let preResume = state.endPause(nowHost: 105.0, hasMicAudioActive: true)
    XCTAssertEqual(preResume.elapsedMs, 0)
    XCTAssertTrue(preResume.resumeMicHardware)
    XCTAssertEqual(state.accumulatedPausedSeconds, 0.0, accuracy: 0.0001)
    XCTAssertEqual(CMTimeCompare(state.pausedDurationOffset, .zero), 0)

    // 2. Strictly monotonic PTS after frame 0 at .zero even on duplicate rawPTS (P1-4a)
    let f0 = state.nextVideoPTS(rawPTS: CMTime(seconds: 20.0, preferredTimescale: 600), nowHost: 106.0)
    XCTAssertNotNil(f0)
    XCTAssertEqual(f0?.isFirstSessionFrame, true)
    XCTAssertEqual(CMTimeCompare(f0!.pts, .zero), 0)
    state.recordVideoFrameWritten(pts: f0!.pts, nowHost: 106.0)
    XCTAssertTrue(state.hasWrittenVideoFrame)

    let f1Dup = state.nextVideoPTS(rawPTS: CMTime(seconds: 20.0, preferredTimescale: 600), nowHost: 106.01)
    XCTAssertNotNil(f1Dup)
    XCTAssertEqual(f1Dup?.isFirstSessionFrame, false)
    XCTAssertGreaterThan(CMTimeCompare(f1Dup!.pts, .zero), 0, "Frame 1 must be strictly > .zero even if rawPTS repeats")
    state.recordVideoFrameWritten(pts: f1Dup!.pts, nowHost: 106.01)

    // 3. mute -> pause -> resume -> unmute MUST re-enable suspended mic hardware (P1-3)
    XCTAssertFalse(state.setMicMuted(true, isRunning: true, isFinishing: false, hasMicAudioActive: true))
    let p2 = state.beginPause(nowHost: 107.0, hasMicAudioActive: true)
    XCTAssertTrue(p2.suspendMicHardware)
    XCTAssertTrue(state.isMicHardwareSuspended)

    let r2 = state.endPause(nowHost: 110.0, hasMicAudioActive: true)
    XCTAssertFalse(r2.resumeMicHardware, "Mic stays suspended on resume while muted")
    XCTAssertTrue(state.isMicHardwareSuspended)
    XCTAssertEqual(state.accumulatedPausedSeconds, 3.0, accuracy: 0.01)

    let shouldResumeOnUnmute = state.setMicMuted(false, isRunning: true, isFinishing: false, hasMicAudioActive: true)
    XCTAssertTrue(shouldResumeOnUnmute, "Unmuting after mute->pause->resume MUST resume suspended mic hardware")
    XCTAssertFalse(state.isMicHardwareSuspended)

    // Verify post-pause PTS subtracts accumulated 3.0s pause offset cleanly
    let f2 = state.nextVideoPTS(rawPTS: CMTime(seconds: 24.5, preferredTimescale: 600), nowHost: 110.5)
    XCTAssertNotNil(f2)
    XCTAssertEqual(CMTimeGetSeconds(f2!.pts), 1.5, accuracy: 0.02)

    // 4. Startup exclusion version catch-up (P1-4c)
    let initialSnap = state.snapshotExclusions()
    XCTAssertEqual(initialSnap.ids, [10])
    let v1 = state.updateExclusions([20, 30])
    XCTAssertEqual(v1, initialSnap.version + 1)
    XCTAssertTrue(state.markExclusionsApplied(version: initialSnap.version), "Must detect newer exclusions arrived during startup")
    XCTAssertEqual(state.snapshotExclusions().ids, [20, 30])
    XCTAssertFalse(state.markExclusionsApplied(version: v1))
  }

  func testAudioMixerResamplesMixesAndHotMutes() throws {
    let mixer = AudioMixer(enableSystem: true, enableMic: true) { _, _ in }

    // Create 44.1kHz mono Float32 mic buffer (0.2 amplitude sine)
    let micSample = try makePcmSampleBuffer(sampleRate: 44_100, channels: 1, frameCount: 2205, amplitude: 0.25)
    // Create 48kHz stereo Float32 system buffer (0.3 amplitude sine)
    let sysSample = try makePcmSampleBuffer(sampleRate: 48_000, channels: 2, frameCount: 2400, amplitude: 0.30)

    mixer.ingest(sampleBuffer: micSample, source: .microphone)
    mixer.ingest(sampleBuffer: sysSample, source: .system)

    let levels = mixer.currentLevels()
    XCTAssertGreaterThan(levels.micRms, 0.05)
    XCTAssertGreaterThan(levels.sysRms, 0.05)

    let drained = mixer.drainMixedSampleBuffers(upToElapsedSeconds: 0.04)
    XCTAssertEqual(drained.count, 2) // 2 x 20ms chunks = 40ms
    XCTAssertEqual(CMSampleBufferGetNumSamples(drained[0]), AudioMixer.chunkFrames)

    mixer.setMicMuted(true)
    let afterMute = mixer.currentLevels()
    XCTAssertEqual(afterMute.micRms, 0.0, accuracy: 0.0001)
    XCTAssertGreaterThan(afterMute.sysRms, 0.05)
  }

  func testVideoOnlySegmentedFmp4WorksCleanly() async throws {
    let url = tempDir.appendingPathComponent("video-only-fmp4.mp4")
    let sink = try FragmentedMp4FileSink(outputURL: url)
    let writer = AVAssetWriter(contentType: .mpeg4Movie)
    writer.outputFileTypeProfile = .mpeg4AppleHLS
    writer.preferredOutputSegmentInterval = CMTime(seconds: 0.5, preferredTimescale: 600)
    writer.initialSegmentStartTime = .zero
    writer.delegate = sink

    let videoInput = AVAssetWriterInput(
      mediaType: .video,
      outputSettings: EncodingMath.videoOutputSettings(width: 160, height: 120, fps: 30, bitrate: 2_000_000)
    )
    videoInput.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: videoInput,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: 160,
        kCVPixelBufferHeightKey as String: 120,
      ]
    )
    writer.add(videoInput)
    XCTAssertTrue(writer.startWriting())
    writer.startSession(atSourceTime: .zero)

    let pb = try makeSolidBGRA(width: 160, height: 120, b: 80, g: 160, r: 220)
    for i in 0..<36 {
      while !videoInput.isReadyForMoreMediaData {
        try await Task.sleep(nanoseconds: 2_000_000)
      }
      XCTAssertTrue(adaptor.append(pb, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: 30)))
    }
    videoInput.markAsFinished()
    await writer.finishWriting()
    sink.close()

    XCTAssertEqual(writer.status, .completed, "Video-only writer error: \(writer.error?.localizedDescription ?? "none")")
    let scan = try IsoBmffScanner.scan(fileURL: url)
    XCTAssertTrue(scan.recoverable)
    XCTAssertTrue(scan.hasFtyp)
    XCTAssertTrue(scan.hasMoov)
    XCTAssertGreaterThanOrEqual(scan.completeFragmentCount, 2)
  }

  private func makePcmSampleBuffer(
    sampleRate: Double,
    channels: Int,
    frameCount: Int,
    amplitude: Float
  ) throws -> CMSampleBuffer {
    var asbd = AudioStreamBasicDescription(
      mSampleRate: sampleRate,
      mFormatID: kAudioFormatLinearPCM,
      mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
      mBytesPerPacket: UInt32(channels * 4),
      mFramesPerPacket: 1,
      mBytesPerFrame: UInt32(channels * 4),
      mChannelsPerFrame: UInt32(channels),
      mBitsPerChannel: 32,
      mReserved: 0
    )
    var formatDesc: CMAudioFormatDescription?
    CMAudioFormatDescriptionCreate(
      allocator: kCFAllocatorDefault,
      asbd: &asbd,
      layoutSize: 0,
      layout: nil,
      magicCookieSize: 0,
      magicCookie: nil,
      extensions: nil,
      formatDescriptionOut: &formatDesc
    )
    guard let desc = formatDesc else {
      throw NSError(domain: "SnapHelperTests", code: 10)
    }
    var samples = [Float](repeating: 0, count: frameCount * channels)
    for f in 0..<frameCount {
      let v = Float(sin(2.0 * Double.pi * 440.0 * Double(f) / sampleRate)) * amplitude
      for ch in 0..<channels {
        samples[f * channels + ch] = v
      }
    }
    let byteCount = samples.count * MemoryLayout<Float>.size
    var block: CMBlockBuffer?
    CMBlockBufferCreateWithMemoryBlock(
      allocator: kCFAllocatorDefault,
      memoryBlock: nil,
      blockLength: byteCount,
      blockAllocator: kCFAllocatorDefault,
      customBlockSource: nil,
      offsetToData: 0,
      dataLength: byteCount,
      flags: 0,
      blockBufferOut: &block
    )
    guard let dataBuf = block else { throw NSError(domain: "SnapHelperTests", code: 11) }
    samples.withUnsafeBytes { raw in
      if let base = raw.baseAddress {
        CMBlockBufferReplaceDataBytes(with: base, blockBuffer: dataBuf, offsetIntoDestination: 0, dataLength: byteCount)
      }
    }
    var sbuf: CMSampleBuffer?
    CMAudioSampleBufferCreateReadyWithPacketDescriptions(
      allocator: kCFAllocatorDefault,
      dataBuffer: dataBuf,
      formatDescription: desc,
      sampleCount: frameCount,
      presentationTimeStamp: .zero,
      packetDescriptions: nil,
      sampleBufferOut: &sbuf
    )
    guard let sampleBuffer = sbuf else { throw NSError(domain: "SnapHelperTests", code: 12) }
    return sampleBuffer
  }

  // MARK: - Synthetic Test Asset Helpers

  private func makeBox(type: String, payload: Data) -> Data {
    var data = Data()
    appendUInt32BE(&data, UInt32(8 + payload.count))
    data.append(contentsOf: type.utf8.prefix(4))
    data.append(payload)
    return data
  }

  private func makeBox64(type: String, payload: Data) -> Data {
    var data = Data()
    appendUInt32BE(&data, 1)
    data.append(contentsOf: type.utf8.prefix(4))
    appendUInt64BE(&data, UInt64(16 + payload.count))
    data.append(payload)
    return data
  }

  private func appendUInt32BE(_ data: inout Data, _ val: UInt32) {
    data.append(UInt8((val >> 24) & 0xFF))
    data.append(UInt8((val >> 16) & 0xFF))
    data.append(UInt8((val >> 8) & 0xFF))
    data.append(UInt8(val & 0xFF))
  }

  private func appendUInt64BE(_ data: inout Data, _ val: UInt64) {
    for shift in stride(from: 56, through: 0, by: -8) {
      data.append(UInt8((val >> UInt64(shift)) & 0xFF))
    }
  }

  private func makeGradientRGBA(width: Int, height: Int, phaseShift: Int = 0) -> [UInt8] {
    var rgba = [UInt8](repeating: 255, count: width * height * 4)
    for y in 0..<height {
      for x in 0..<width {
        let idx = (y * width + x) * 4
        rgba[idx] = UInt8(((x * 255) / max(1, width - 1) + phaseShift) % 256)
        rgba[idx + 1] = UInt8(((y * 255) / max(1, height - 1)) % 256)
        rgba[idx + 2] = UInt8(((x + y) * 2 + phaseShift) % 256)
        rgba[idx + 3] = 255
      }
    }
    return rgba
  }

  private func paintRect(
    _ rgba: inout [UInt8],
    canvasWidth: Int,
    left: Int,
    top: Int,
    rectW: Int,
    rectH: Int,
    r: UInt8,
    g: UInt8,
    b: UInt8
  ) {
    for y in top..<(top + rectH) {
      for x in left..<(left + rectW) {
        let idx = (y * canvasWidth + x) * 4
        rgba[idx] = r
        rgba[idx + 1] = g
        rgba[idx + 2] = b
        rgba[idx + 3] = 255
      }
    }
  }

  private func sampleCenterRGB(pngURL: URL) throws -> (r: Int, g: Int, b: Int) {
    guard let src = CGImageSourceCreateWithURL(pngURL as CFURL, nil),
          let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil)
    else {
      throw NSError(domain: "SnapHelperTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to read PNG"])
    }
    let w = cgImg.width
    let h = cgImg.height
    var rgba = [UInt8](repeating: 0, count: w * h * 4)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
      data: &rgba,
      width: w,
      height: h,
      bitsPerComponent: 8,
      bytesPerRow: w * 4,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      throw NSError(domain: "SnapHelperTests", code: 2)
    }
    ctx.draw(cgImg, in: CGRect(x: 0, y: 0, width: w, height: h))
    let centerIdx = ((h / 2) * w + (w / 2)) * 4
    return (Int(rgba[centerIdx]), Int(rgba[centerIdx + 1]), Int(rgba[centerIdx + 2]))
  }

  /// Generates a real offline fragmented MP4 (`ftyp + moov + (moof + mdat)+`, 8-bit H.264 High BT.709
  /// + 48kHz Stereo AAC-LC) via `FragmentedMp4FileSink` with distinct color bands:
  /// 0..0.5s RED, 0.5..1.0s GREEN, 1.0..1.5s BLUE.
  private func generateSyntheticFragmentedMp4(
    at url: URL,
    width: Int,
    height: Int,
    fps: Int,
    durationSeconds: Double
  ) async throws {
    let sink = try FragmentedMp4FileSink(outputURL: url)
    let writer = AVAssetWriter(contentType: .mpeg4Movie)
    writer.outputFileTypeProfile = .mpeg4AppleHLS
    writer.preferredOutputSegmentInterval = CMTime(seconds: 0.5, preferredTimescale: 600)
    writer.initialSegmentStartTime = .zero
    writer.delegate = sink

    let videoSettings = EncodingMath.videoOutputSettings(
      width: width,
      height: height,
      fps: fps,
      bitrate: 2_000_000
    )
    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    videoInput.expectsMediaDataInRealTime = false

    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: videoInput,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
      ]
    )

    let audioInput = AVAssetWriterInput(
      mediaType: .audio,
      outputSettings: EncodingMath.audioOutputSettings(bitrate: 160_000)
    )
    audioInput.expectsMediaDataInRealTime = false

    writer.add(videoInput)
    writer.add(audioInput)
    XCTAssertTrue(writer.startWriting())
    writer.startSession(atSourceTime: .zero)

    // Pre-build the 3 color pixel buffers (RED 0..0.5s, GREEN 0.5..1.0s, BLUE 1.0..1.5s)
    let redPB = try makeSolidBGRA(width: width, height: height, b: 20, g: 20, r: 235)
    let greenPB = try makeSolidBGRA(width: width, height: height, b: 20, g: 235, r: 20)
    let bluePB = try makeSolidBGRA(width: width, height: height, b: 235, g: 20, r: 20)

    // Write video and audio concurrently via requestMediaDataWhenReady so fragmented AVAssetWriter
    // interleaves both tracks without ever stalling on one track waiting for the other!
    let totalFrames = Int((durationSeconds * Double(fps)).rounded())
    let sampleRate = 48_000
    let chunkFrames = 960
    let totalAudioFrames = Int(durationSeconds * Double(sampleRate))

    var asbd = AudioStreamBasicDescription(
      mSampleRate: Double(sampleRate),
      mFormatID: kAudioFormatLinearPCM,
      mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
      mBytesPerPacket: 8,
      mFramesPerPacket: 1,
      mBytesPerFrame: 8,
      mChannelsPerFrame: 2,
      mBitsPerChannel: 32,
      mReserved: 0
    )
    var formatDesc: CMAudioFormatDescription?
    CMAudioFormatDescriptionCreate(
      allocator: kCFAllocatorDefault,
      asbd: &asbd,
      layoutSize: 0,
      layout: nil,
      magicCookieSize: 0,
      magicCookie: nil,
      extensions: nil,
      formatDescriptionOut: &formatDesc
    )
    guard let audioDesc = formatDesc else {
      XCTFail("Failed to create synthetic audio format description")
      return
    }

    struct UncheckedBox<T>: @unchecked Sendable { let value: T }
    let vInBox = UncheckedBox(value: videoInput)
    let adaptorBox = UncheckedBox(value: adaptor)
    let aInBox = UncheckedBox(value: audioInput)
    let redBox = UncheckedBox(value: redPB)
    let greenBox = UncheckedBox(value: greenPB)
    let blueBox = UncheckedBox(value: bluePB)
    let audioDescBox = UncheckedBox(value: audioDesc)

    let group = DispatchGroup()
    let vQueue = DispatchQueue(label: "com.snap.test.synth.video")
    let aQueue = DispatchQueue(label: "com.snap.test.synth.audio")

    var frameIdx = 0
    var videoDone = false
    group.enter()
    videoInput.requestMediaDataWhenReady(on: vQueue) {
      guard !videoDone else { return }
      let vIn = vInBox.value
      let ad = adaptorBox.value
      while vIn.isReadyForMoreMediaData && frameIdx < totalFrames {
        let tSec = Double(frameIdx) / Double(fps)
        let pb: CVPixelBuffer
        if tSec < 0.5 {
          pb = redBox.value
        } else if tSec < 1.0 {
          pb = greenBox.value
        } else {
          pb = blueBox.value
        }
        let pts = CMTime(value: CMTimeValue(frameIdx), timescale: CMTimeScale(fps))
        _ = ad.append(pb, withPresentationTime: pts)
        frameIdx += 1
      }
      if frameIdx >= totalFrames {
        videoDone = true
        vIn.markAsFinished()
        group.leave()
      }
    }

    var writtenFrames = 0
    var audioDone = false
    group.enter()
    audioInput.requestMediaDataWhenReady(on: aQueue) {
      guard !audioDone else { return }
      let aIn = aInBox.value
      let desc = audioDescBox.value
      while aIn.isReadyForMoreMediaData && writtenFrames < totalAudioFrames {
        let count = min(chunkFrames, totalAudioFrames - writtenFrames)
        var samples = [Float](repeating: 0, count: count * 2)
        for i in 0..<count {
          let phase = 2.0 * Double.pi * 440.0 * Double(writtenFrames + i) / Double(sampleRate)
          let v = Float(sin(phase) * 0.25)
          samples[i * 2] = v
          samples[i * 2 + 1] = v
        }
        let byteCount = samples.count * MemoryLayout<Float>.size
        var blockBuf: CMBlockBuffer?
        CMBlockBufferCreateWithMemoryBlock(
          allocator: kCFAllocatorDefault,
          memoryBlock: nil,
          blockLength: byteCount,
          blockAllocator: kCFAllocatorDefault,
          customBlockSource: nil,
          offsetToData: 0,
          dataLength: byteCount,
          flags: 0,
          blockBufferOut: &blockBuf
        )
        guard let block = blockBuf else { break }
        samples.withUnsafeBytes { raw in
          if let base = raw.baseAddress {
            CMBlockBufferReplaceDataBytes(with: base, blockBuffer: block, offsetIntoDestination: 0, dataLength: byteCount)
          }
        }
        var sbuf: CMSampleBuffer?
        let pts = CMTime(value: CMTimeValue(writtenFrames), timescale: CMTimeScale(sampleRate))
        CMAudioSampleBufferCreateReadyWithPacketDescriptions(
          allocator: kCFAllocatorDefault,
          dataBuffer: block,
          formatDescription: desc,
          sampleCount: count,
          presentationTimeStamp: pts,
          packetDescriptions: nil,
          sampleBufferOut: &sbuf
        )
        if let sbuf {
          _ = aIn.append(sbuf)
        }
        writtenFrames += count
      }
      if writtenFrames >= totalAudioFrames {
        audioDone = true
        aIn.markAsFinished()
        group.leave()
      }
    }

    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      group.notify(queue: DispatchQueue.global(qos: .userInitiated)) {
        continuation.resume()
      }
    }

    await writer.finishWriting()
    sink.close()
    XCTAssertEqual(writer.status, .completed, "Writer failed: \(writer.error?.localizedDescription ?? "none")")
  }

  private func makeSolidBGRA(
    width: Int,
    height: Int,
    b: UInt8,
    g: UInt8,
    r: UInt8
  ) throws -> CVPixelBuffer {
    var pb: CVPixelBuffer?
    let status = CVPixelBufferCreate(
      kCFAllocatorDefault,
      width,
      height,
      kCVPixelFormatType_32BGRA,
      [
        kCVPixelBufferCGImageCompatibilityKey: true,
        kCVPixelBufferCGBitmapContextCompatibilityKey: true,
      ] as CFDictionary,
      &pb
    )
    guard status == kCVReturnSuccess, let pixelBuffer = pb else {
      throw NSError(domain: "SnapHelperTests", code: 3)
    }
    CVPixelBufferLockBaseAddress(pixelBuffer, [])
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }
    guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else { return pixelBuffer }
    let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
    let ptr = base.assumingMemoryBound(to: UInt8.self)
    for y in 0..<height {
      let row = y * bytesPerRow
      for x in 0..<width {
        let p = row + x * 4
        ptr[p] = b
        ptr[p + 1] = g
        ptr[p + 2] = r
        ptr[p + 3] = 255
      }
    }
    return pixelBuffer
  }

  // MARK: - 14. Timeline Preview (Filmstrip Thumbnails + Audio Waveform Peaks)

  func testTimelinePreviewFilmstripAndWaveform() async throws {
    let mp4URL = tempDir.appendingPathComponent("timeline-sample.mp4")
    try await generateSyntheticFragmentedMp4(
      at: mp4URL,
      width: 320,
      height: 180,
      fps: 30,
      durationSeconds: 1.5
    )

    let preview = try await TimelinePreviewCommand.generate(
      videoPath: mp4URL.path,
      frameCount: 6,
      peakCount: 24,
      thumbWidth: 120
    )

    XCTAssertTrue(preview.ok)
    XCTAssertGreaterThanOrEqual(preview.durationMs, 1_300)
    XCTAssertTrue(preview.hasAudio)
    XCTAssertEqual(preview.thumbnails.count, 6)
    for thumb in preview.thumbnails {
      XCTAssertTrue(thumb.dataUrl.hasPrefix("data:image/jpeg;base64,"))
      XCTAssertGreaterThan(thumb.dataUrl.count, 100)
    }
    XCTAssertEqual(preview.waveformPeaks.count, 24)
    XCTAssertTrue(preview.waveformPeaks.contains { $0 > 0.2 }, "Expected non-zero audio peaks from 440Hz sine")
    for peak in preview.waveformPeaks {
      XCTAssertGreaterThanOrEqual(peak, 0.0)
      XCTAssertLessThanOrEqual(peak, 1.0)
    }
  }

  func testTimelinePreviewVideoOnlyWithoutAudioTrack() async throws {
    let mp4URL = tempDir.appendingPathComponent("timeline-video-only.mp4")
    try await generateSyntheticMp4Custom(
      at: mp4URL,
      width: 320,
      height: 180,
      fps: 30,
      durationSeconds: 3.5,
      includeAudio: false,
      silentAudio: false
    )

    let preview = try await TimelinePreviewCommand.generate(
      videoPath: mp4URL.path,
      frameCount: 8,
      peakCount: 32,
      thumbWidth: 160
    )

    XCTAssertTrue(preview.ok)
    XCTAssertFalse(preview.hasAudio)
    XCTAssertTrue(preview.waveformPeaks.isEmpty)
    XCTAssertEqual(preview.thumbnails.count, 8)
    for thumb in preview.thumbnails {
      XCTAssertTrue(thumb.dataUrl.hasPrefix("data:image/jpeg;base64,"))
    }
  }

  func testTimelinePreviewSilentAudioTrackHasZeroPeaks() async throws {
    let mp4URL = tempDir.appendingPathComponent("timeline-silent-audio.mp4")
    try await generateSyntheticMp4Custom(
      at: mp4URL,
      width: 320,
      height: 180,
      fps: 30,
      durationSeconds: 3.2,
      includeAudio: true,
      silentAudio: true
    )

    let preview = try await TimelinePreviewCommand.generate(
      videoPath: mp4URL.path,
      frameCount: 6,
      peakCount: 40,
      thumbWidth: 120
    )

    XCTAssertTrue(preview.ok)
    XCTAssertTrue(preview.hasAudio)
    XCTAssertEqual(preview.waveformPeaks.count, 40)
    XCTAssertEqual(preview.thumbnails.count, 6)
    for peak in preview.waveformPeaks {
      XCTAssertFalse(peak.isNaN)
      XCTAssertEqual(peak, 0.0, accuracy: 1e-6)
    }
  }

  func testTimelinePreviewMissingAndCorruptFilesThrow() async throws {
    let missingPath = tempDir.appendingPathComponent("does-not-exist.mp4").path
    do {
      _ = try await TimelinePreviewCommand.generate(videoPath: missingPath)
      XCTFail("Expected TimelinePreviewError.fileNotFound")
    } catch let err as TimelinePreviewError {
      switch err {
      case let .fileNotFound(path):
        XCTAssertEqual(path, missingPath)
      }
    }

    let corruptURL = tempDir.appendingPathComponent("corrupt.mp4")
    try Data([0x00, 0x01, 0x02, 0x03]).write(to: corruptURL)
    do {
      _ = try await TimelinePreviewCommand.generate(videoPath: corruptURL.path)
      XCTFail("Expected corrupt file to fail loading")
    } catch {
      // Expected failure on unreadable/corrupt container
    }
  }

  func testTimelinePreviewParameterClampingAndShortVideoNarrowing() async throws {
    let longEnoughURL = tempDir.appendingPathComponent("timeline-clamp.mp4")
    try await generateSyntheticMp4Custom(
      at: longEnoughURL,
      width: 640,
      height: 360,
      fps: 30,
      durationSeconds: 3.5,
      includeAudio: true,
      silentAudio: false
    )

    // Upper clamp: frameCount <= 24, peakCount <= 200, thumbWidth <= 360
    let upper = try await TimelinePreviewCommand.generate(
      videoPath: longEnoughURL.path,
      frameCount: 100,
      peakCount: 500,
      thumbWidth: 9999
    )
    XCTAssertTrue(upper.ok)
    XCTAssertEqual(upper.thumbnails.count, 24)
    XCTAssertEqual(upper.waveformPeaks.count, 200)
    if let firstThumb = upper.thumbnails.first, let dims = decodeDataUrlImageSize(firstThumb.dataUrl) {
      XCTAssertLessThanOrEqual(dims.width, 360)
      XCTAssertGreaterThanOrEqual(dims.width, 350)
    } else {
      XCTFail("Expected decodable JPEG thumbnail for upper clamp")
    }

    // Lower clamp: frameCount >= 1, peakCount >= 8, thumbWidth >= 64
    let lower = try await TimelinePreviewCommand.generate(
      videoPath: longEnoughURL.path,
      frameCount: -5,
      peakCount: 1,
      thumbWidth: 10
    )
    XCTAssertTrue(lower.ok)
    XCTAssertEqual(lower.thumbnails.count, 1)
    XCTAssertEqual(lower.waveformPeaks.count, 8)
    if let firstThumb = lower.thumbnails.first, let dims = decodeDataUrlImageSize(firstThumb.dataUrl) {
      XCTAssertEqual(dims.width, 64)
    } else {
      XCTFail("Expected decodable JPEG thumbnail for lower clamp")
    }

    // Very short clip (~0.1s) narrows thumbnail count instead of decoding 12 identical frames
    let tinyURL = tempDir.appendingPathComponent("timeline-tiny.mp4")
    try await generateSyntheticMp4Custom(
      at: tinyURL,
      width: 320,
      height: 180,
      fps: 30,
      durationSeconds: 0.1,
      includeAudio: false,
      silentAudio: false
    )
    let tiny = try await TimelinePreviewCommand.generate(
      videoPath: tinyURL.path,
      frameCount: 12,
      peakCount: 20,
      thumbWidth: 120
    )
    XCTAssertTrue(tiny.ok)
    XCTAssertEqual(tiny.thumbnails.count, 1)
  }

  private func decodeDataUrlImageSize(_ dataUrl: String) -> (width: Int, height: Int)? {
    let prefix = "data:image/jpeg;base64,"
    guard dataUrl.hasPrefix(prefix) else { return nil }
    let b64 = String(dataUrl.dropFirst(prefix.count))
    guard let data = Data(base64Encoded: b64),
          let src = CGImageSourceCreateWithData(data as CFData, nil),
          let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil)
    else {
      return nil
    }
    return (cgImg.width, cgImg.height)
  }

  private func generateSyntheticMp4Custom(
    at url: URL,
    width: Int,
    height: Int,
    fps: Int,
    durationSeconds: Double,
    includeAudio: Bool,
    silentAudio: Bool,
    audioDurationSeconds: Double? = nil
  ) async throws {
    let sink = try FragmentedMp4FileSink(outputURL: url)
    let writer = AVAssetWriter(contentType: .mpeg4Movie)
    writer.outputFileTypeProfile = .mpeg4AppleHLS
    writer.preferredOutputSegmentInterval = CMTime(seconds: 0.5, preferredTimescale: 600)
    writer.initialSegmentStartTime = .zero
    writer.delegate = sink

    let videoSettings = EncodingMath.videoOutputSettings(
      width: width,
      height: height,
      fps: fps,
      bitrate: 1_500_000
    )
    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    videoInput.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: videoInput,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
      ]
    )
    writer.add(videoInput)

    let audioInput: AVAssetWriterInput?
    if includeAudio {
      let input = AVAssetWriterInput(
        mediaType: .audio,
        outputSettings: EncodingMath.audioOutputSettings(bitrate: 128_000)
      )
      input.expectsMediaDataInRealTime = false
      writer.add(input)
      audioInput = input
    } else {
      audioInput = nil
    }

    XCTAssertTrue(writer.startWriting())
    writer.startSession(atSourceTime: .zero)

    let solidPB = try makeSolidBGRA(width: width, height: height, b: 180, g: 120, r: 40)
    let totalFrames = max(1, Int((durationSeconds * Double(fps)).rounded()))
    let sampleRate = 48_000
    let chunkFrames = 960
    let totalAudioFrames = max(
      chunkFrames,
      Int((audioDurationSeconds ?? durationSeconds) * Double(sampleRate))
    )

    struct UncheckedBox<T>: @unchecked Sendable { let value: T }
    let vInBox = UncheckedBox(value: videoInput)
    let adaptorBox = UncheckedBox(value: adaptor)
    let pbBox = UncheckedBox(value: solidPB)

    let group = DispatchGroup()
    let vQueue = DispatchQueue(label: "com.snap.test.synth.custom.video")
    var frameIdx = 0
    var videoDone = false
    group.enter()
    videoInput.requestMediaDataWhenReady(on: vQueue) {
      guard !videoDone else { return }
      let vIn = vInBox.value
      let ad = adaptorBox.value
      while vIn.isReadyForMoreMediaData && frameIdx < totalFrames {
        let pts = CMTime(value: CMTimeValue(frameIdx), timescale: CMTimeScale(fps))
        _ = ad.append(pbBox.value, withPresentationTime: pts)
        frameIdx += 1
      }
      if frameIdx >= totalFrames {
        videoDone = true
        vIn.markAsFinished()
        group.leave()
      }
    }

    if let audioInput {
      var asbd = AudioStreamBasicDescription(
        mSampleRate: Double(sampleRate),
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
        mBytesPerPacket: 8,
        mFramesPerPacket: 1,
        mBytesPerFrame: 8,
        mChannelsPerFrame: 2,
        mBitsPerChannel: 32,
        mReserved: 0
      )
      var formatDesc: CMAudioFormatDescription?
      CMAudioFormatDescriptionCreate(
        allocator: kCFAllocatorDefault,
        asbd: &asbd,
        layoutSize: 0,
        layout: nil,
        magicCookieSize: 0,
        magicCookie: nil,
        extensions: nil,
        formatDescriptionOut: &formatDesc
      )
      guard let audioDesc = formatDesc else {
        XCTFail("Failed to create audio format description")
        return
      }

      let aInBox = UncheckedBox(value: audioInput)
      let audioDescBox = UncheckedBox(value: audioDesc)
      let aQueue = DispatchQueue(label: "com.snap.test.synth.custom.audio")
      var writtenFrames = 0
      var audioDone = false
      group.enter()
      audioInput.requestMediaDataWhenReady(on: aQueue) {
        guard !audioDone else { return }
        let aIn = aInBox.value
        let desc = audioDescBox.value
        while aIn.isReadyForMoreMediaData && writtenFrames < totalAudioFrames {
          let count = min(chunkFrames, totalAudioFrames - writtenFrames)
          var samples = [Float](repeating: 0, count: count * 2)
          if !silentAudio {
            for i in 0..<count {
              let phase = 2.0 * Double.pi * 440.0 * Double(writtenFrames + i) / Double(sampleRate)
              let v = Float(sin(phase) * 0.35)
              samples[i * 2] = v
              samples[i * 2 + 1] = v
            }
          }
          let byteCount = samples.count * MemoryLayout<Float>.size
          var blockBuf: CMBlockBuffer?
          CMBlockBufferCreateWithMemoryBlock(
            allocator: kCFAllocatorDefault,
            memoryBlock: nil,
            blockLength: byteCount,
            blockAllocator: kCFAllocatorDefault,
            customBlockSource: nil,
            offsetToData: 0,
            dataLength: byteCount,
            flags: 0,
            blockBufferOut: &blockBuf
          )
          guard let block = blockBuf else { break }
          samples.withUnsafeBytes { raw in
            if let base = raw.baseAddress {
              CMBlockBufferReplaceDataBytes(with: base, blockBuffer: block, offsetIntoDestination: 0, dataLength: byteCount)
            }
          }
          var sbuf: CMSampleBuffer?
          let pts = CMTime(value: CMTimeValue(writtenFrames), timescale: CMTimeScale(sampleRate))
          CMAudioSampleBufferCreateReadyWithPacketDescriptions(
            allocator: kCFAllocatorDefault,
            dataBuffer: block,
            formatDescription: desc,
            sampleCount: count,
            presentationTimeStamp: pts,
            packetDescriptions: nil,
            sampleBufferOut: &sbuf
          )
          if let sbuf {
            _ = aIn.append(sbuf)
          }
          writtenFrames += count
        }
        if writtenFrames >= totalAudioFrames {
          audioDone = true
          aIn.markAsFinished()
          group.leave()
        }
      }
    }

    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      group.notify(queue: DispatchQueue.global(qos: .userInitiated)) {
        continuation.resume()
      }
    }

    await writer.finishWriting()
    sink.close()
    XCTAssertEqual(writer.status, .completed, "Writer failed: \(writer.error?.localizedDescription ?? "none")")
  }

  // MARK: - 7. Multi-Display Space-Change Filter & Cross-Space Window Probe CLI Parsing

  func testSpaceChangeFilterSuppressesOtherDisplaySpaceSwitches() {
    // Single display always emits space-changed
    XCTAssertTrue(
      SpaceChangeFilter.shouldEmitSpaceChanged(
        displayCount: 1,
        previousVisibleWindows: [101, 102],
        currentVisibleWindows: [101, 102]
      )
    )

    // Multi-display with identical non-empty visible windows on recorded display -> another display switched Spaces
    XCTAssertFalse(
      SpaceChangeFilter.shouldEmitSpaceChanged(
        displayCount: 2,
        previousVisibleWindows: [101, 102],
        currentVisibleWindows: [101, 102]
      )
    )

    // Multi-display where recorded display's visible window set changed -> emit space-changed
    XCTAssertTrue(
      SpaceChangeFilter.shouldEmitSpaceChanged(
        displayCount: 2,
        previousVisibleWindows: [101, 102],
        currentVisibleWindows: [201, 202]
      )
    )

    // Multi-display with empty desktop or unavailable snapshot -> conservative emit
    XCTAssertTrue(
      SpaceChangeFilter.shouldEmitSpaceChanged(
        displayCount: 2,
        previousVisibleWindows: [],
        currentVisibleWindows: []
      )
    )
    XCTAssertTrue(
      SpaceChangeFilter.shouldEmitSpaceChanged(
        displayCount: 2,
        previousVisibleWindows: nil,
        currentVisibleWindows: [101]
      )
    )
  }

  func testWindowsCommandParseWindowId() {
    XCTAssertEqual(WindowsCommand.parseWindowId(args: ["--window-id", "42819"]), 42819)
    XCTAssertEqual(WindowsCommand.parseWindowId(args: ["--exclude-pid", "99", "--window-id", "7"]), 7)
    XCTAssertNil(WindowsCommand.parseWindowId(args: ["--exclude-pid", "99"]))
    XCTAssertNil(WindowsCommand.parseWindowId(args: ["--window-id", "not-a-number"]))
  }

  func testWindowsCommandFiltersGhostShellOffscreenAndFinderDesktopWindows() {
    func makeWindowInfo(
      id: Int,
      owner: String,
      title: String = "",
      rect: CGRect = CGRect(x: 100, y: 100, width: 800, height: 600),
      layer: Int = 0,
      pid: Int32 = 500,
      alpha: Double = 1.0,
      isOnscreen: Bool? = true
    ) -> [String: Any] {
      var dict: [String: Any] = [
        kCGWindowNumber as String: NSNumber(value: id),
        kCGWindowOwnerName as String: owner,
        kCGWindowName as String: title,
        kCGWindowBounds as String: rect.dictionaryRepresentation as NSDictionary,
        kCGWindowLayer as String: NSNumber(value: layer),
        kCGWindowOwnerPID as String: NSNumber(value: pid),
        kCGWindowAlpha as String: NSNumber(value: alpha),
      ]
      if let isOnscreen {
        dict[kCGWindowIsOnscreen as String] = NSNumber(value: isOnscreen)
      }
      return dict
    }

    let displays = [
      CGRect(x: 0, y: 0, width: 1440, height: 900),
      CGRect(x: 1440, y: 0, width: 1920, height: 1080),
    ]

    let rawList: [[String: Any]] = [
      // Real user windows (should be kept — on-screen windows have kCGWindowIsOnscreen == true)
      makeWindowInfo(id: 101, owner: "Safari", title: "GitHub"),
      makeWindowInfo(id: 102, owner: "Code", title: "snap", isOnscreen: true),
      makeWindowInfo(id: 103, owner: "Finder", title: "Documents"),
      makeWindowInfo(
        id: 104,
        owner: "Finder",
        title: "Desktop",
        rect: CGRect(x: 0, y: 0, width: 1440, height: 900)
      ),
      makeWindowInfo(
        id: 105,
        owner: "访达",
        title: "",
        rect: CGRect(x: 200, y: 120, width: 920, height: 480)
      ),

      // Off-screen windows (must be filtered — both explicit false and absent key per CGWindow.h)
      makeWindowInfo(id: 201, owner: "Safari", title: "Hidden Tab", isOnscreen: false),
      makeWindowInfo(id: 202, owner: "Code", title: "Other Space", isOnscreen: nil),

      // System shell / overlay owners (must be filtered)
      makeWindowInfo(id: 301, owner: "Window Server", title: ""),
      makeWindowInfo(id: 302, owner: "Wallpaper", title: "Wallpaper-Image"),
      makeWindowInfo(id: 303, owner: "Dock", title: ""),
      makeWindowInfo(id: 304, owner: "WindowManager", title: ""),
      makeWindowInfo(id: 305, owner: "Control Center", title: ""),
      makeWindowInfo(id: 306, owner: "Notification Center", title: ""),
      makeWindowInfo(id: 307, owner: "SystemUIServer", title: ""),
      makeWindowInfo(id: 308, owner: "Spotlight", title: ""),
      makeWindowInfo(id: 309, owner: "loginwindow", title: ""),
      makeWindowInfo(id: 310, owner: "程序坞", title: ""),
      makeWindowInfo(id: 311, owner: "控制中心", title: ""),
      makeWindowInfo(id: 312, owner: "通知中心", title: ""),
      makeWindowInfo(id: 313, owner: "墙纸", title: ""),
      makeWindowInfo(id: 314, owner: "聚焦", title: ""),

      // Untitled full-desktop Finder wallpaper windows (must be filtered)
      makeWindowInfo(
        id: 401,
        owner: "Finder",
        title: "",
        rect: CGRect(x: 0, y: 0, width: 1440, height: 900)
      ),
      makeWindowInfo(
        id: 402,
        owner: "访达",
        title: "   ",
        rect: CGRect(x: 1440, y: 0, width: 1920, height: 1080)
      ),
      makeWindowInfo(
        id: 403,
        owner: "Finder",
        title: "",
        rect: CGRect(x: 0, y: 0, width: 3360, height: 1080)
      ),

      // Existing baseline filters (must stay filtered)
      makeWindowInfo(id: 501, owner: "Safari", title: "Excluded PID", pid: 999),
      makeWindowInfo(id: 502, owner: "Safari", title: "Non-zero layer", layer: 25),
      makeWindowInfo(id: 503, owner: "Safari", title: "Transparent", alpha: 0.005),
      makeWindowInfo(
        id: 504,
        owner: "Safari",
        title: "Tiny",
        rect: CGRect(x: 10, y: 10, width: 32, height: 32)
      ),
    ]

    let filtered = WindowsCommand.filterWindowList(
      rawList: rawList,
      excludePid: 999,
      displayBounds: displays
    )
    XCTAssertEqual(filtered.map(\.windowId), [101, 102, 103, 104, 105])
  }

  func testWindowsCommandFiltersAbsentIsOnscreenKey() {
    let rect = CGRect(x: 100, y: 100, width: 800, height: 600)
    let onscreenWindow: [String: Any] = [
      kCGWindowNumber as String: NSNumber(value: 1),
      kCGWindowOwnerName as String: "Safari",
      kCGWindowName as String: "Visible",
      kCGWindowBounds as String: rect.dictionaryRepresentation as NSDictionary,
      kCGWindowLayer as String: NSNumber(value: 0),
      kCGWindowOwnerPID as String: NSNumber(value: 500),
      kCGWindowAlpha as String: NSNumber(value: 1.0),
      kCGWindowIsOnscreen as String: NSNumber(value: true),
    ]
    let absentKeyWindow: [String: Any] = [
      kCGWindowNumber as String: NSNumber(value: 2),
      kCGWindowOwnerName as String: "Safari",
      kCGWindowName as String: "Offscreen Absent Key",
      kCGWindowBounds as String: rect.dictionaryRepresentation as NSDictionary,
      kCGWindowLayer as String: NSNumber(value: 0),
      kCGWindowOwnerPID as String: NSNumber(value: 500),
      kCGWindowAlpha as String: NSNumber(value: 1.0),
    ]

    let filtered = WindowsCommand.filterWindowList(
      rawList: [onscreenWindow, absentKeyWindow],
      displayBounds: [CGRect(x: 0, y: 0, width: 1440, height: 900)]
    )
    XCTAssertEqual(filtered.map(\.windowId), [1])
  }

  // MARK: - 8. Telemetry Pause/Resume Clock Sync, Cross-Language Math Parity & Metal Compositor E2E

  func testTelemetryRecorderPauseResumeClockSyncAndMarkPersistence() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("snap-telemetry-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let telemetryFile = dir.appendingPathComponent("telemetry.jsonl")
    final class ClockBox: @unchecked Sendable {
      let lock = NSLock()
      var timeline = RecordingTimelineState()
      var hostNow: CFAbsoluteTime = 100.0
      var pointer = TelemetryRecorder.RawPointerSample(
        quartzLocation: CGPoint(x: 200, y: 150),
        leftButtonDown: false,
        rightButtonDown: false,
        cursorShape: "arrow"
      )
    }

    let box = ClockBox()
    let bounds = CGRect(x: 100, y: 50, width: 1000, height: 500)

    // Anchor first frame at hostNow = 100.0
    _ = box.timeline.nextVideoPTS(rawPTS: CMTime(seconds: 10.0, preferredTimescale: 600), nowHost: box.hostNow)

    let recorder = TelemetryRecorder(
      outputPath: telemetryFile.path,
      elapsedMsProvider: {
        box.lock.lock()
        defer { box.lock.unlock() }
        guard !box.timeline.isPaused else { return nil }
        return Int((box.timeline.currentElapsedSeconds(nowHost: box.hostNow) * 1000.0).rounded())
      },
      captureRectProvider: { bounds },
      pointerSampler: {
        box.lock.lock()
        defer { box.lock.unlock() }
        return box.pointer
      }
    )

    recorder.start()
    // Ensure file handle opens on recorder queue before synchronous sampleNow calls
    recorder.sampleNow()

    // t = 0.5s: move + left click
    box.lock.lock()
    box.hostNow = 100.5
    box.pointer = TelemetryRecorder.RawPointerSample(
      quartzLocation: CGPoint(x: 600, y: 300),
      leftButtonDown: true,
      rightButtonDown: false,
      cursorShape: "pointer"
    )
    box.lock.unlock()
    recorder.sampleNow()

    // Pause for 5 full seconds: samples during pause MUST be ignored
    box.lock.lock()
    _ = box.timeline.beginPause(nowHost: 101.0, hasMicAudioActive: false)
    box.hostNow = 104.0
    box.pointer = TelemetryRecorder.RawPointerSample(
      quartzLocation: CGPoint(x: 900, y: 400),
      leftButtonDown: true,
      rightButtonDown: false,
      cursorShape: "arrow"
    )
    box.lock.unlock()
    recorder.sampleNow()

    // Resume at host 106.0 (elapsed = 1.0s), then click at host 106.4 -> elapsed MUST be 1400ms (zero drift!)
    box.lock.lock()
    _ = box.timeline.endPause(nowHost: 106.0, hasMicAudioActive: false)
    box.hostNow = 106.4
    box.pointer = TelemetryRecorder.RawPointerSample(
      quartzLocation: CGPoint(x: 350, y: 175),
      leftButtonDown: true,
      rightButtonDown: false,
      cursorShape: "arrow"
    )
    box.lock.unlock()
    recorder.sampleNow()
    recorder.recordHighlightMark()
    recorder.stop(deleteFile: false)

    let parsed = ParsedTelemetry.load(fromPath: telemetryFile.path)
    XCTAssertEqual(parsed.clicks.count, 2)
    XCTAssertEqual(parsed.clicks[0].tMs, 500, accuracy: 2.0)
    XCTAssertEqual(parsed.clicks[0].x, 0.5, accuracy: 0.001)
    XCTAssertEqual(parsed.clicks[0].y, 0.5, accuracy: 0.001)
    XCTAssertEqual(parsed.clicks[1].tMs, 1400, accuracy: 2.0)
    XCTAssertEqual(parsed.clicks[1].x, 0.25, accuracy: 0.001)
    XCTAssertEqual(parsed.clicks[1].y, 0.25, accuracy: 0.001)
    XCTAssertEqual(parsed.marks.count, 1)
    XCTAssertEqual(parsed.marks[0].tMs, 1400, accuracy: 2.0)
  }

  func testVideoEffectsEvaluatorGoldenParityWithCore() {
    // Mirrors golden fixture in packages/core/src/video-effects.test.ts (<= 1px tolerance)
    let backdrop = TranscodeBackdropSpec(
      preset: "pr-compact",
      padding: 24,
      outerRadius: 14,
      innerRadius: 8,
      background: "#141416",
      shadow: true
    )
    let stage = VideoEffectsEvaluator.computeStageLayout(
      sourceWidth: 1920,
      sourceHeight: 1080,
      backdrop: backdrop,
      aspectRatio: "auto"
    )
    XCTAssertEqual(stage.padding, 36, accuracy: 0.01)
    XCTAssertEqual(stage.innerRadius, 12, accuracy: 0.01)
    XCTAssertEqual(stage.stageWidth, 1992)
    XCTAssertEqual(stage.stageHeight, 1152)
    XCTAssertEqual(stage.videoFrameRect, CGRect(x: 36, y: 36, width: 1920, height: 1080))

    let telemetry = ParsedTelemetry(
      cursorSamples: [
        ParsedTelemetryCursorSample(tMs: 0, x: 0.05, y: 0.05, shape: "arrow", inside: true),
        ParsedTelemetryCursorSample(tMs: 100, x: 0.25, y: 0.25, shape: "arrow", inside: true),
        ParsedTelemetryCursorSample(tMs: 200, x: 0.45, y: 0.35, shape: "arrow", inside: true),
        ParsedTelemetryCursorSample(tMs: 1000, x: 0.08, y: 0.08, shape: "pointer", inside: true),
      ],
      clicks: [ParsedTelemetryClick(tMs: 1000, x: 0.08, y: 0.08, button: "left")],
      marks: []
    )
    let global = TranscodeGlobalEffectsSpec(
      preset: "demo-pro",
      backdrop: backdrop,
      aspectRatio: "auto",
      cursor: TranscodeCursorSpec(mode: "enhanced", scale: 1.25, smoothing: "gentle", clickRipple: "ring", autoHideIdleMs: 2500)
    )
    let clips = [TranscodeClipSpec(id: "clip-1", sourceStartMs: 0, sourceEndMs: 16_000, speed: 1.0, mute: false)]
    let zoom = TranscodeEffectSpec(
      id: "zoom-corner",
      kind: "zoom",
      clipId: "clip-1",
      sourceStartMs: 500,
      sourceEndMs: 2500,
      enabled: true,
      origin: "manual",
      scale: 2.0,
      focusMode: "fixed-point",
      anchor: PointPayload(x: 0.05, y: 0.05),
      enterMs: 300,
      exitMs: 300,
      easing: "smooth"
    )

    let segments = VideoEffectsEvaluator.buildTimelineSegments(clips: clips)
    let smoothed = VideoEffectsEvaluator.buildSmoothedCursorTrack(
      samples: telemetry.cursorSamples,
      smoothing: "gentle",
      clicks: telemetry.clicks
    )
    let frame = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 1140,
      segments: segments,
      stage: stage,
      globalEffects: global,
      effects: [zoom],
      telemetry: telemetry,
      smoothedTrack: smoothed
    )

    XCTAssertEqual(frame.camera.scale, 2.0, accuracy: 1e-4)
    XCTAssertEqual(frame.camera.centerX, 0.25, accuracy: 1e-4)
    XCTAssertEqual(frame.camera.centerY, 0.25, accuracy: 1e-4)
    XCTAssertEqual(Double(frame.camera.cropRect.origin.x), 0.0, accuracy: 1e-4)
    XCTAssertEqual(Double(frame.camera.cropRect.origin.y), 0.0, accuracy: 1e-4)
    XCTAssertEqual(Double(frame.camera.cropRect.width), 0.5, accuracy: 1e-4)
    XCTAssertEqual(Double(frame.camera.cropRect.height), 0.5, accuracy: 1e-4)
    XCTAssertEqual(frame.cursor.ripples.count, 1)
    XCTAssertEqual(frame.cursor.ripples[0].progress, 0.5, accuracy: 1e-4)

    let stagePt = VideoEffectsEvaluator.sourceNormToStage(nx: 0.25, ny: 0.25, stage: frame.stage, camera: frame.camera)
    XCTAssertEqual(Double(stagePt.x), 36.0 + 960.0, accuracy: 0.5)
    XCTAssertEqual(Double(stagePt.y), 36.0 + 540.0, accuracy: 0.5)
  }

  func testTranscodeVideoEffectsCompositorMultiClipSpeedAndEffectsE2E() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("snap-v2-e2e-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let rawMp4 = dir.appendingPathComponent("raw.mp4")
    try await generateSyntheticFragmentedMp4(at: rawMp4, width: 640, height: 360, fps: 30, durationSeconds: 1.5)

    let telemetryFile = dir.appendingPathComponent("telemetry.jsonl")
    let telemetryText = """
    {"t":0,"k":"c","x":0.2,"y":0.2,"s":"arrow","in":true}
    {"t":500,"k":"c","x":0.5,"y":0.5,"s":"pointer","in":true}
    {"t":500,"k":"click","x":0.5,"y":0.5,"b":"left"}
    {"t":1200,"k":"c","x":0.7,"y":0.6,"s":"ibeam","in":true}
    """
    try telemetryText.write(to: telemetryFile, atomically: true, encoding: .utf8)

    // Clip 1: [0..1000ms] at 2x speed (-> 500ms), Clip 2: [1000..1500ms] at 1x speed (-> 500ms) => ~1000ms total
    let clips = [
      TranscodeClipSpec(id: "clip-1", sourceStartMs: 0, sourceEndMs: 1000, speed: 2.0, mute: false, transitionIn: "none"),
      TranscodeClipSpec(id: "clip-2", sourceStartMs: 1000, sourceEndMs: 1500, speed: 1.0, mute: true, transitionIn: "fade"),
    ]
    let global = TranscodeGlobalEffectsSpec(
      preset: "demo-pro",
      backdrop: TranscodeBackdropSpec(preset: "pr-compact", padding: 24, outerRadius: 14, innerRadius: 8, background: "#141416", shadow: true),
      aspectRatio: "16:9",
      cursor: TranscodeCursorSpec(mode: "enhanced", scale: 1.25, smoothing: "gentle", clickRipple: "ring", autoHideIdleMs: 2500)
    )
    let effects: [TranscodeEffectSpec] = [
      TranscodeEffectSpec(
        id: "zoom-1",
        kind: "zoom",
        clipId: "clip-1",
        sourceStartMs: 100,
        sourceEndMs: 900,
        enabled: true,
        scale: 1.6,
        focusMode: "fixed-point",
        anchor: PointPayload(x: 0.5, y: 0.5),
        enterMs: 150,
        exitMs: 150,
        easing: "smooth"
      ),
      TranscodeEffectSpec(
        id: "redact-1",
        kind: "redact",
        clipId: "clip-1",
        sourceStartMs: 0,
        sourceEndMs: 1000,
        enabled: true,
        rect: RectPayload(x: 0.1, y: 0.1, width: 0.3, height: 0.2),
        mode: "mosaic",
        intensity: 12
      ),
      TranscodeEffectSpec(
        id: "spot-1",
        kind: "spotlight",
        clipId: "clip-2",
        sourceStartMs: 1000,
        sourceEndMs: 1500,
        enabled: true,
        rect: RectPayload(x: 0.25, y: 0.25, width: 0.5, height: 0.5),
        dimOpacity: 0.55,
        radius: 8,
        fadeMs: 100
      ),
      TranscodeEffectSpec(
        id: "callout-1",
        kind: "callout",
        clipId: "clip-2",
        sourceStartMs: 1000,
        sourceEndMs: 1500,
        enabled: true,
        fadeMs: 100,
        annotation: TranscodeAnnotationPayload(
          id: "ann-1",
          type: "arrow",
          ink: "crimson",
          strokeWidth: 3,
          halo: true,
          rect: nil,
          radius: nil,
          fillOpacity: nil,
          start: PointPayload(x: 100, y: 100),
          end: PointPayload(x: 320, y: 180),
          curveOffset: nil,
          points: nil,
          highlighter: nil,
          position: nil,
          text: nil,
          fontSize: nil,
          fontFamily: nil,
          withPill: nil,
          stepNumber: nil
        )
      ),
    ]

    // 1. Composited MP4 Original
    let outMp4 = dir.appendingPathComponent("composited.mp4")
    let outPoster = dir.appendingPathComponent("poster.jpg")
    let mp4Summary = try await TranscodeCommand.run(
      config: TranscodeHelperConfig(
        inputPath: rawMp4.path,
        outputPath: outMp4.path,
        posterPath: outPoster.path,
        format: .mp4Original,
        clips: clips,
        globalEffects: global,
        effects: effects,
        telemetryPath: telemetryFile.path
      ),
      onProgress: { _, _ in }
    )
    // 640x360 with pr-compact (unitScale=0.75 -> pad=18) => 676x396 -> 16:9 => 704x396
    XCTAssertGreaterThan(mp4Summary.width, 640)
    XCTAssertGreaterThan(mp4Summary.height, 360)
    XCTAssertEqual(mp4Summary.width % 2, 0)
    XCTAssertEqual(mp4Summary.height % 2, 0)
    XCTAssertGreaterThan(mp4Summary.durationMs, 800)
    XCTAssertLessThan(mp4Summary.durationMs, 1250)
    XCTAssertTrue(FileManager.default.fileExists(atPath: outPoster.path))

    // 2. Composited PR <10MB
    let outPr = dir.appendingPathComponent("composited-pr.mp4")
    let prSummary = try await TranscodeCommand.run(
      config: TranscodeHelperConfig(
        inputPath: rawMp4.path,
        outputPath: outPr.path,
        format: .mp4Pr10mb,
        clips: clips,
        globalEffects: global,
        effects: effects,
        telemetryPath: telemetryFile.path
      ),
      onProgress: { _, _ in }
    )
    XCTAssertLessThan(prSummary.sizeBytes, Int64(EncodingMath.defaultPrMaxBytes))
    XCTAssertGreaterThan(prSummary.sizeBytes, 1000)

    // 3. Composited MIT Delta GIF
    let outGif = dir.appendingPathComponent("composited.gif")
    let gifSummary = try await TranscodeCommand.run(
      config: TranscodeHelperConfig(
        inputPath: rawMp4.path,
        outputPath: outGif.path,
        format: .gifCompact,
        gifMaxWidth: 480,
        gifFps: 10,
        clips: clips,
        globalEffects: global,
        effects: effects,
        telemetryPath: telemetryFile.path
      ),
      onProgress: { _, _ in }
    )
    XCTAssertLessThanOrEqual(gifSummary.width, 480)
    XCTAssertGreaterThan(gifSummary.sizeBytes, 200)
    let gifBytes = try Data(contentsOf: outGif)
    XCTAssertEqual(String(data: gifBytes.prefix(6), encoding: .ascii), "GIF89a")
  }

  func testStreamControlSerializerEnforcesStrictNonReentrantFifoOrder() async {
    final class TraceBox: @unchecked Sendable {
      private let lock = NSLock()
      private var events: [String] = []
      private var inFlight = 0
      private var maxInFlight = 0

      func enter(_ tag: String) {
        lock.withLock {
          inFlight += 1
          if inFlight > maxInFlight { maxInFlight = inFlight }
          events.append("start:\(tag)")
        }
      }

      func leave(_ tag: String) {
        lock.withLock {
          inFlight -= 1
          events.append("end:\(tag)")
        }
      }

      func snapshot() -> (events: [String], maxInFlight: Int) {
        lock.withLock { (events, maxInFlight) }
      }
    }

    let serializer = StreamControlSerializer()
    let trace = TraceBox()
    let done = expectation(description: "all operations complete")

    serializer.enqueue {
      trace.enter("1")
      try? await Task.sleep(nanoseconds: 40_000_000)
      trace.leave("1")
    }
    serializer.enqueue {
      trace.enter("2")
      try? await Task.sleep(nanoseconds: 10_000_000)
      trace.leave("2")
    }
    serializer.enqueue {
      trace.enter("3")
      trace.leave("3")
      done.fulfill()
    }

    await fulfillment(of: [done], timeout: 2.0)
    serializer.finish()
    let snap = trace.snapshot()
    XCTAssertEqual(snap.maxInFlight, 1)
    XCTAssertEqual(snap.events, ["start:1", "end:1", "start:2", "end:2", "start:3", "end:3"])
  }

  func testOrphanGuardStartTriggersImmediatelyForReparentedPidAndOnChildExit() {
    let reparentedExp = expectation(description: "pid 1 triggers immediately")
    let reparentedGuard = OrphanGuard(parentPid: 1) { reason in
      XCTAssertEqual(reason, "parent-already-exited")
      reparentedExp.fulfill()
    }
    reparentedGuard.start()
    wait(for: [reparentedExp], timeout: 1.0)
    reparentedGuard.stop()

    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/bin/sleep")
    proc.arguments = ["0.05"]
    do {
      try proc.run()
    } catch {
      XCTFail("Failed to launch sleep helper process: \(error)")
      return
    }
    let exitExp = expectation(description: "child exit triggers orphan guard")
    let exitGuard = OrphanGuard(parentPid: proc.processIdentifier) { _ in
      exitExp.fulfill()
    }
    exitGuard.start()
    wait(for: [exitExp], timeout: 2.0)
    exitGuard.stop()
    proc.waitUntilExit()
  }

  func testIsoBmffWriteTruncatedCopyRejectsSamePathAndShortRead() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("snap-isobmff-guard-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let src = dir.appendingPathComponent("source.mp4")
    let payload = Data(repeating: 0xAB, count: 64)
    try payload.write(to: src)

    XCTAssertThrowsError(try IsoBmffScanner.writeTruncatedCopy(from: src, to: src, validByteLength: 32))
    XCTAssertEqual(try Data(contentsOf: src), payload)

    let dst = dir.appendingPathComponent("dst.mp4")
    XCTAssertThrowsError(try IsoBmffScanner.writeTruncatedCopy(from: src, to: dst, validByteLength: 128))
  }

  func testPrBitratePlanDownscalesPortraitVideoUnderTightBudget() {
    let plan = EncodingMath.computePrBitratePlan(
      sourceWidth: 1080,
      sourceHeight: 1920,
      durationSec: 180.0,
      includeAudio: true
    )
    XCTAssertLessThanOrEqual(plan.outputSize.height, 960)
    XCTAssertLessThanOrEqual(plan.outputSize.width, 540)
    XCTAssertEqual(plan.outputSize.width % 2, 0)
    XCTAssertEqual(plan.outputSize.height % 2, 0)
  }

  func testExtractFrameReportsActualTimeAndVfrLongFrameDuration() async throws {
    let vfrURL = tempDir.appendingPathComponent("vfr-held-frame.mp4")
    let writer = try AVAssetWriter(outputURL: vfrURL, fileType: .mp4)
    let videoSettings = EncodingMath.videoOutputSettings(
      width: 160,
      height: 120,
      fps: 30,
      bitrate: 800_000
    )
    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    videoInput.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: videoInput,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: 160,
        kCVPixelBufferHeightKey as String: 120,
      ]
    )
    writer.add(videoInput)
    XCTAssertTrue(writer.startWriting())
    writer.startSession(atSourceTime: .zero)

    let grayPB = try makeSolidBGRA(width: 160, height: 120, b: 64, g: 64, r: 64)
    let whitePB = try makeSolidBGRA(width: 160, height: 120, b: 255, g: 255, r: 255)
    let bluePB = try makeSolidBGRA(width: 160, height: 120, b: 220, g: 40, r: 20)
    let schedule: [(Double, CVPixelBuffer)] = [
      (0.000, grayPB),
      (1.000, whitePB),
      (1.520, bluePB),
      (2.000, bluePB),
    ]
    for (sec, pb) in schedule {
      while !videoInput.isReadyForMoreMediaData {
        try await Task.sleep(nanoseconds: 5_000_000)
      }
      XCTAssertTrue(
        adaptor.append(pb, withPresentationTime: CMTime(seconds: sec, preferredTimescale: 600))
      )
    }
    videoInput.markAsFinished()
    await writer.finishWriting()
    XCTAssertEqual(writer.status, .completed)

    let png1100 = tempDir.appendingPathComponent("vfr-1100.png")
    let res1100 = try await ExtractFrameCommand.extractFrame(
      videoPath: vfrURL.path,
      timeMs: 1100,
      outputPngPath: png1100.path
    )
    XCTAssertTrue(res1100.ok)
    XCTAssertNotNil(res1100.actualTimeMs)
    XCTAssertLessThanOrEqual(abs((res1100.actualTimeMs ?? 0) - 1000), 2)
    XCTAssertGreaterThanOrEqual(res1100.actualFrameDurationMs ?? 0, 500)

    let png1400 = tempDir.appendingPathComponent("vfr-1400.png")
    let res1400 = try await ExtractFrameCommand.extractFrame(
      videoPath: vfrURL.path,
      timeMs: 1400,
      outputPngPath: png1400.path
    )
    XCTAssertTrue(res1400.ok)
    XCTAssertLessThanOrEqual(abs((res1400.actualTimeMs ?? 0) - 1000), 2)
    XCTAssertGreaterThanOrEqual(res1400.actualFrameDurationMs ?? 0, 500)
  }

  func testRound17OrphanedRedactionRejectionOneMsClipAndFrameDurationIntervalRedaction() async throws {
    // 1) VideoEffectsEvaluator display-interval redaction across clip seams and mid-frame spans
    let stage = VideoEffectsEvaluator.computeStageLayout(
      sourceWidth: 640,
      sourceHeight: 360,
      backdrop: TranscodeBackdropSpec(preset: "none", padding: 0, outerRadius: 0, innerRadius: 0, background: "#000000", shadow: false),
      aspectRatio: "auto"
    )
    let global = TranscodeGlobalEffectsSpec(
      preset: "none",
      backdrop: TranscodeBackdropSpec(preset: "none", padding: 0, outerRadius: 0, innerRadius: 0, background: "#000000", shadow: false),
      aspectRatio: "auto",
      cursor: TranscodeCursorSpec(mode: "hidden", scale: 1.0, smoothing: "none", clickRipple: "none", autoHideIdleMs: 0)
    )
    let seamClips = [
      TranscodeClipSpec(id: "clip-a", sourceStartMs: 0, sourceEndMs: 1001, speed: 1.0, mute: false),
      TranscodeClipSpec(id: "clip-b", sourceStartMs: 1001, sourceEndMs: 1002, speed: 1.0, mute: false),
    ]
    let redactB = TranscodeEffectSpec(
      id: "redact-b",
      kind: "redact",
      clipId: "clip-b",
      sourceStartMs: 1001,
      sourceEndMs: 1002,
      enabled: true,
      rect: RectPayload(x: 0.1, y: 0.1, width: 0.5, height: 0.5),
      mode: "solid"
    )
    let seamSegments = VideoEffectsEvaluator.buildTimelineSegments(clips: seamClips)
    let instantFrame = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 1000.0,
      segments: seamSegments,
      stage: stage,
      globalEffects: global,
      effects: [redactB],
      telemetry: .empty,
      smoothedTrack: [],
      frameDurationMs: 0.0
    )
    XCTAssertEqual(instantFrame.redacts.count, 0)

    let intervalFrame = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 1000.0,
      segments: seamSegments,
      stage: stage,
      globalEffects: global,
      effects: [redactB],
      telemetry: .empty,
      smoothedTrack: [],
      frameDurationMs: 1000.0 / 30.0
    )
    XCTAssertEqual(intervalFrame.redacts.map { $0.block.id }, ["redact-b"])

    // Mid-frame redaction inside a single clip
    let singleClip = [TranscodeClipSpec(id: "clip-1", sourceStartMs: 0, sourceEndMs: 2000, speed: 1.0, mute: false)]
    let midRedact = TranscodeEffectSpec(
      id: "redact-mid",
      kind: "redact",
      clipId: "clip-1",
      sourceStartMs: 1010,
      sourceEndMs: 1015,
      enabled: true,
      rect: RectPayload(x: 0.2, y: 0.2, width: 0.4, height: 0.4),
      mode: "solid"
    )
    let singleSegments = VideoEffectsEvaluator.buildTimelineSegments(clips: singleClip)
    let midHit = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 1000.0,
      segments: singleSegments,
      stage: stage,
      globalEffects: global,
      effects: [midRedact],
      telemetry: .empty,
      smoothedTrack: [],
      frameDurationMs: 1000.0 / 30.0
    )
    XCTAssertEqual(midHit.redacts.map { $0.block.id }, ["redact-mid"])

    let midMiss = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 900.0,
      segments: singleSegments,
      stage: stage,
      globalEffects: global,
      effects: [midRedact],
      telemetry: .empty,
      smoothedTrack: [],
      frameDurationMs: 1000.0 / 30.0
    )
    XCTAssertEqual(midMiss.redacts.count, 0)

    // 2) validateEnabledRedactions rejects orphaned enabled redactions and allows disabled ones
    let orphanEffect = TranscodeEffectSpec(
      id: "redact-orphan",
      kind: "redact",
      clipId: "clip-missing",
      sourceStartMs: 0,
      sourceEndMs: 500,
      enabled: true,
      rect: RectPayload(x: 0, y: 0, width: 1, height: 1),
      mode: "solid"
    )
    XCTAssertThrowsError(
      try TranscodeCommand.validateEnabledRedactions(clips: singleClip, effects: [orphanEffect])
    ) { err in
      guard case TranscodeError.orphanedRedaction = err else {
        XCTFail("Expected TranscodeError.orphanedRedaction, got \(err)")
        return
      }
    }
    let disabledOrphan = TranscodeEffectSpec(
      id: "redact-disabled",
      kind: "redact",
      clipId: "clip-missing",
      sourceStartMs: 0,
      sourceEndMs: 500,
      enabled: false,
      rect: RectPayload(x: 0, y: 0, width: 1, height: 1),
      mode: "solid"
    )
    XCTAssertNoThrow(
      try TranscodeCommand.validateEnabledRedactions(clips: singleClip, effects: [disabledOrphan])
    )

    // 3) End-to-end TranscodeCommand.run rejects orphaned redaction and exports exact 1ms clip cleanly
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("snap-r17-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let rawMp4 = dir.appendingPathComponent("raw.mp4")
    try await generateSyntheticFragmentedMp4(at: rawMp4, width: 160, height: 120, fps: 30, durationSeconds: 1.5)

    let orphanOut = dir.appendingPathComponent("orphan-out.mp4")
    do {
      _ = try await TranscodeCommand.run(
        config: TranscodeHelperConfig(
          inputPath: rawMp4.path,
          outputPath: orphanOut.path,
          format: .mp4Original,
          clips: [TranscodeClipSpec(id: "clip-1", sourceStartMs: 0, sourceEndMs: 500, speed: 1.0, mute: false)],
          effects: [orphanEffect]
        ),
        onProgress: { _, _ in }
      )
      XCTFail("Expected TranscodeCommand.run to throw TranscodeError.orphanedRedaction")
    } catch TranscodeError.orphanedRedaction {
      XCTAssertFalse(FileManager.default.fileExists(atPath: orphanOut.path))
    }

    // Exact 1ms clip [1000, 1001) exports cleanly via 60000 timescale (MP4 + GIF)
    let oneMsMp4 = dir.appendingPathComponent("one-ms.mp4")
    let mp4Summary = try await TranscodeCommand.run(
      config: TranscodeHelperConfig(
        inputPath: rawMp4.path,
        outputPath: oneMsMp4.path,
        format: .mp4Original,
        clips: [TranscodeClipSpec(id: "clip-1ms", sourceStartMs: 1000, sourceEndMs: 1001, speed: 1.0, mute: true)]
      ),
      onProgress: { _, _ in }
    )
    XCTAssertGreaterThan(mp4Summary.sizeBytes, 0)
    XCTAssertTrue(FileManager.default.fileExists(atPath: oneMsMp4.path))

    let oneMsGif = dir.appendingPathComponent("one-ms.gif")
    let gifSummary = try await TranscodeCommand.run(
      config: TranscodeHelperConfig(
        inputPath: rawMp4.path,
        outputPath: oneMsGif.path,
        format: .gifCompact,
        clips: [TranscodeClipSpec(id: "clip-1ms", sourceStartMs: 1000, sourceEndMs: 1001, speed: 1.0, mute: true)]
      ),
      onProgress: { _, _ in }
    )
    XCTAssertGreaterThan(gifSummary.sizeBytes, 0)
    XCTAssertTrue(FileManager.default.fileExists(atPath: oneMsGif.path))
  }

  func testRound18SpeedEndRedactionPrecisionPostInsertOrphanCheckAndV1SubMsCutParity() async throws {
    // 1) P1-2: 4x speed clip [0, 1001) has exact timeline duration 250.25ms (NOT rounded to 250ms),
    // so the final 30fps frame interval covers [1000, 1001) and applies the 1ms trailing redaction.
    let speedClips = [
      TranscodeClipSpec(id: "fast-1", sourceStartMs: 0, sourceEndMs: 1001, speed: 4.0, mute: true)
    ]
    let speedSegments = VideoEffectsEvaluator.buildTimelineSegments(clips: speedClips)
    XCTAssertEqual(speedSegments.count, 1)
    XCTAssertEqual(speedSegments[0].timelineDurationMs, 250.25, accuracy: 1e-6)

    let tailRedact = TranscodeEffectSpec(
      id: "redact-tail-1ms",
      kind: "redact",
      clipId: "fast-1",
      sourceStartMs: 1000,
      sourceEndMs: 1001,
      enabled: true,
      rect: RectPayload(x: 0.1, y: 0.1, width: 0.5, height: 0.5),
      mode: "solid"
    )
    let noBackdrop = TranscodeBackdropSpec(
      preset: "none",
      padding: 0,
      outerRadius: 0,
      innerRadius: 0,
      background: "#000000",
      shadow: false
    )
    let stage = VideoEffectsEvaluator.computeStageLayout(
      sourceWidth: 640,
      sourceHeight: 360,
      backdrop: noBackdrop,
      aspectRatio: "auto"
    )
    let global = TranscodeGlobalEffectsSpec(
      preset: "raw",
      backdrop: noBackdrop,
      aspectRatio: "auto",
      cursor: TranscodeCursorSpec(
        mode: "hidden",
        scale: 1,
        smoothing: "none",
        clickRipple: "none",
        autoHideIdleMs: 0
      )
    )
    let lastFrameAt30Fps = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 7.0 * (1000.0 / 30.0), // 233.333ms..266.667ms overlaps [250.0, 250.25) -> [1000, 1001)
      segments: speedSegments,
      stage: stage,
      globalEffects: global,
      effects: [tailRedact],
      telemetry: .empty,
      smoothedTrack: [],
      frameDurationMs: 1000.0 / 30.0
    )
    XCTAssertEqual(
      lastFrameAt30Fps.redacts.map { $0.block.id },
      ["redact-tail-1ms"],
      "Round-18 P1-2: 4x clip [0, 1001) MUST NOT drop trailing [1000, 1001) redaction due to ms rounding"
    )

    // 2) P2-4 parity: V1 sub-1ms cut-trim intersection MUST NOT be dropped before merging
    let keptSubMsCuts = EncodingMath.computeKeptSegments(
      durationMs: 2000.0,
      trim: TimeRangeMs(startMs: 1000.0, endMs: 2000.0),
      cutSegments: [
        TimeRangeMs(startMs: 0.0, endMs: 1000.8),
        TimeRangeMs(startMs: 1001.2, endMs: 2000.0),
      ]
    )
    XCTAssertEqual(keptSubMsCuts.count, 0)

    // 3) P2-6: Media with 1.0s video track + 2.0s audio track -> clip B [1000, 1001) gets dropped
    // when intersecting with video track timeRange, so post-insert validation MUST throw orphanedRedaction.
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("snap-r18-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let mismatchedTracksMp4 = dir.appendingPathComponent("short-video-long-audio.mp4")
    try await generateSyntheticMp4Custom(
      at: mismatchedTracksMp4,
      width: 160,
      height: 120,
      fps: 30,
      durationSeconds: 1.0,
      includeAudio: true,
      silentAudio: true,
      audioDurationSeconds: 2.0
    )

    let droppedClipRedact = TranscodeEffectSpec(
      id: "redact-on-dropped-clip-b",
      kind: "redact",
      clipId: "clip-b",
      sourceStartMs: 1000,
      sourceEndMs: 1001,
      enabled: true,
      rect: RectPayload(x: 0, y: 0, width: 1, height: 1),
      mode: "solid"
    )
    let outMp4 = dir.appendingPathComponent("should-not-exist.mp4")
    do {
      _ = try await TranscodeCommand.run(
        config: TranscodeHelperConfig(
          inputPath: mismatchedTracksMp4.path,
          outputPath: outMp4.path,
          format: .mp4Original,
          clips: [
            TranscodeClipSpec(id: "clip-a", sourceStartMs: 0, sourceEndMs: 900, speed: 1.0, mute: false),
            TranscodeClipSpec(id: "clip-b", sourceStartMs: 1000, sourceEndMs: 1001, speed: 1.0, mute: false),
          ],
          effects: [droppedClipRedact]
        ),
        onProgress: { _, _ in }
      )
      XCTFail("Round-18 P2-6: Expected TranscodeError.orphanedRedaction when video-track clamping drops clip-b")
    } catch TranscodeError.orphanedRedaction {
      XCTAssertFalse(FileManager.default.fileExists(atPath: outMp4.path))
    }
  }

  func testRound19Gif30sTailRedactionCapAndOriginal1MsTrim() async throws {
    // 1) P1-10: Three-clip project A=[0,1001)@4x + B=[1001,30750)@1x + C=[30750,30751)@4x (with redaction)
    // has Core duration 30000ms and exact duration 29999.5ms (0.75ms remaining before C).
    // capGifClips MUST retain clip C and its redaction MUST be evaluated in the final 10fps GIF frame.
    let clips30s = [
      TranscodeClipSpec(id: "clip-a", sourceStartMs: 0, sourceEndMs: 1001, speed: 4.0, mute: true),
      TranscodeClipSpec(id: "clip-b", sourceStartMs: 1001, sourceEndMs: 30750, speed: 1.0, mute: true),
      TranscodeClipSpec(id: "clip-c", sourceStartMs: 30750, sourceEndMs: 30751, speed: 4.0, mute: true),
    ]
    let capped = TranscodeCommand.capGifClips(clips30s)
    XCTAssertEqual(
      capped.map(\.id),
      ["clip-a", "clip-b", "clip-c"],
      "Round-19 P1-10: capGifClips MUST retain 4x 1ms tail clip C when 0.75ms remains under 30s cap"
    )

    let segments = VideoEffectsEvaluator.buildTimelineSegments(clips: capped)
    XCTAssertEqual(segments.count, 3)
    XCTAssertEqual(segments[2].timelineStartMs, 29999.25, accuracy: 1e-6)
    XCTAssertEqual(segments[2].timelineDurationMs, 0.25, accuracy: 1e-6)

    let tailRedact = TranscodeEffectSpec(
      id: "redact-clip-c",
      kind: "redact",
      clipId: "clip-c",
      sourceStartMs: 30750,
      sourceEndMs: 30751,
      enabled: true,
      rect: RectPayload(x: 0.2, y: 0.2, width: 0.5, height: 0.5),
      mode: "solid"
    )
    let noBackdrop = TranscodeBackdropSpec(
      preset: "none",
      padding: 0,
      outerRadius: 0,
      innerRadius: 0,
      background: "#000000",
      shadow: false
    )
    let stage = VideoEffectsEvaluator.computeStageLayout(
      sourceWidth: 640,
      sourceHeight: 360,
      backdrop: noBackdrop,
      aspectRatio: "auto"
    )
    let global = TranscodeGlobalEffectsSpec(
      preset: "raw",
      backdrop: noBackdrop,
      aspectRatio: "auto",
      cursor: TranscodeCursorSpec(
        mode: "hidden",
        scale: 1,
        smoothing: "none",
        clickRipple: "none",
        autoHideIdleMs: 0
      )
    )
    let lastGifFrame = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 29900.0,
      segments: segments,
      stage: stage,
      globalEffects: global,
      effects: [tailRedact],
      telemetry: .empty,
      smoothedTrack: [],
      frameDurationMs: 100.0
    )
    XCTAssertEqual(
      lastGifFrame.redacts.map { $0.block.id },
      ["redact-clip-c"],
      "Round-19 P1-10: Final 10fps GIF frame at 29900ms MUST include clip C redaction"
    )

    // Partial tail clip [30750, 30751)@1x with 0.75ms remaining MUST also be kept (truncated to 0.75ms = 45 ticks)
    let clips1xTail = [
      TranscodeClipSpec(id: "clip-a", sourceStartMs: 0, sourceEndMs: 1001, speed: 4.0, mute: true),
      TranscodeClipSpec(id: "clip-b", sourceStartMs: 1001, sourceEndMs: 30750, speed: 1.0, mute: true),
      TranscodeClipSpec(id: "clip-c-1x", sourceStartMs: 30750, sourceEndMs: 30751, speed: 1.0, mute: true),
    ]
    let capped1x = TranscodeCommand.capGifClips(clips1xTail)
    XCTAssertEqual(capped1x.map(\.id), ["clip-a", "clip-b", "clip-c-1x"])
    XCTAssertEqual(capped1x[2].sourceEndMs - capped1x[2].sourceStartMs, 0.75, accuracy: 1e-6)

    // 2) P2-1: mp4Original export with 1ms start trim (sourceStartMs: 1, no other effects)
    // MUST NOT take faststartRemuxNoEdits passthrough (stage must report "encoding", not "remuxing").
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("snap-r19-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let rawMp4 = dir.appendingPathComponent("raw-1ms-trim.mp4")
    try await generateSyntheticFragmentedMp4(at: rawMp4, width: 160, height: 120, fps: 30, durationSeconds: 1.5)

    final class StageCollector: @unchecked Sendable {
      private let lock = NSLock()
      private var stages: [String] = []
      func append(_ stage: String) {
        lock.withLock { stages.append(stage) }
      }
      func snapshot() -> [String] {
        lock.withLock { stages }
      }
    }
    let stages = StageCollector()
    let trimmedOut = dir.appendingPathComponent("trimmed-1ms.mp4")
    let summary = try await TranscodeCommand.run(
      config: TranscodeHelperConfig(
        inputPath: rawMp4.path,
        outputPath: trimmedOut.path,
        format: .mp4Original,
        clips: [
          TranscodeClipSpec(id: "clip-1", sourceStartMs: 1.0, sourceEndMs: 1500.0, speed: 1.0, mute: false)
        ]
      ),
      onProgress: { _, stage in stages.append(stage) }
    )
    XCTAssertGreaterThan(summary.sizeBytes, 0)
    let recordedStages = stages.snapshot()
    XCTAssertFalse(
      recordedStages.contains("remuxing"),
      "Round-19 P2-1: 1ms start trim MUST NOT bypass re-encode via faststartRemuxNoEdits (stages=\(recordedStages))"
    )
    XCTAssertTrue(
      recordedStages.contains("encoding"),
      "Round-19 P2-1: 1ms start trim MUST execute re-encode pipeline (stages=\(recordedStages))"
    )
  }

  // MARK: - Wave 4 Audit Regression Tests

  func testWave4MonotonicHostClockElapsedParity() {
    let startHost = RecordingSessionController.monotonicHostSeconds()
    var timeline = RecordingTimelineState()
    let first = timeline.nextVideoPTS(
      rawPTS: CMTime(seconds: 100.0, preferredTimescale: 600),
      nowHost: startHost
    )
    XCTAssertNotNil(first)

    let nowHost = RecordingSessionController.monotonicHostSeconds()
    let elapsedWithMonotonicMs = Int((timeline.currentElapsedSeconds(nowHost: nowHost) * 1000.0).rounded())
    XCTAssertGreaterThanOrEqual(elapsedWithMonotonicMs, 0)
    XCTAssertLessThan(
      elapsedWithMonotonicMs,
      5_000,
      "Monotonic host clock elapsedMs must stay near 0ms right after first frame, got \(elapsedWithMonotonicMs)ms"
    )

    // Verify wall-clock CFAbsoluteTimeGetCurrent() differs massively from monotonic host uptime
    // (confirming the old bug would have produced a multi-year epoch jump in telemetry timestamps).
    let wallClockDelta = abs(CFAbsoluteTimeGetCurrent() - startHost)
    XCTAssertGreaterThan(
      wallClockDelta,
      86_400.0,
      "CFAbsoluteTimeGetCurrent (2001 epoch) and CMClockGetHostTimeClock (boot uptime) must not be mixed"
    )

    // Verify pause/resume arithmetic on the same monotonic host clock stays exact
    let paused = timeline.beginPause(nowHost: startHost + 2.0, hasMicAudioActive: false)
    XCTAssertEqual(paused.elapsedMs, 2_000)
    let resumed = timeline.endPause(nowHost: startHost + 5.0, hasMicAudioActive: false)
    XCTAssertEqual(resumed.elapsedMs, 2_000)
    let afterResumeMs = Int((timeline.currentElapsedSeconds(nowHost: startHost + 6.5) * 1000.0).rounded())
    XCTAssertEqual(afterResumeMs, 3_500)
  }

  func testWave4TelemetryRecorderIdempotentStopAndKeystrokePersistence() throws {
    // 1) Rapid start/stop cycles (both with and without keystroke capture enabled) must never deadlock or crash
    for idx in 0..<12 {
      let path = tempDir.appendingPathComponent("rapid-\(idx).jsonl").path
      let recorder = TelemetryRecorder(
        outputPath: path,
        elapsedMsProvider: { 100 },
        captureRectProvider: { CGRect(x: 0, y: 0, width: 1280, height: 720) },
        pointerSampler: { nil },
        captureKeystrokes: idx % 2 == 0
      )
      recorder.start()
      recorder.stop(deleteFile: true)
      recorder.stop(deleteFile: false)
    }

    // 2) Keystroke JSONL persistence + idempotent double-stop (second stop(deleteFile: true) MUST NOT delete saved file!)
    final class TestClockState: @unchecked Sendable {
      private let lock = NSLock()
      private var clockMs: Int = 500
      private var callbackCount: Int = 0
      func nowMs() -> Int { lock.withLock { clockMs } }
      func setMs(_ value: Int) { lock.withLock { clockMs = value } }
      func incrementCallbacks() { lock.withLock { callbackCount += 1 } }
      func callbacks() -> Int { lock.withLock { callbackCount } }
    }
    let persistedPath = tempDir.appendingPathComponent("persisted-keys.jsonl").path
    let clockState = TestClockState()
    let recorder = TelemetryRecorder(
      outputPath: persistedPath,
      elapsedMsProvider: { clockState.nowMs() },
      captureRectProvider: { CGRect(x: 0, y: 0, width: 1280, height: 720) },
      pointerSampler: { nil },
      captureKeystrokes: false,
      onKeystroke: { _, _, _ in
        clockState.incrementCallbacks()
      }
    )
    recorder.start()
    recorder.recordFormattedKeystroke(label: "⌘K", isShortcut: true)
    clockState.setMs(950)
    recorder.recordFormattedKeystroke(label: "A", isShortcut: false)
    clockState.setMs(1200)
    recorder.recordFormattedKeystroke(label: "⌘\"", isShortcut: true)
    recorder.stop(deleteFile: false)

    // Second stop with deleteFile: true MUST be a strict no-op
    recorder.stop(deleteFile: true)
    // Post-stop keystrokes MUST be ignored
    clockState.setMs(2000)
    recorder.recordFormattedKeystroke(label: "⌘Z", isShortcut: true)

    XCTAssertTrue(
      FileManager.default.fileExists(atPath: persistedPath),
      "Second stop(deleteFile: true) must NOT delete telemetry already saved by first stop(deleteFile: false)"
    )
    let parsed = ParsedTelemetry.load(fromPath: persistedPath)
    XCTAssertEqual(parsed.keystrokes.count, 3)
    XCTAssertEqual(parsed.keystrokes[0], ParsedTelemetryKeystroke(tMs: 500, label: "⌘K", isShortcut: true))
    XCTAssertEqual(parsed.keystrokes[1], ParsedTelemetryKeystroke(tMs: 950, label: "A", isShortcut: false))
    XCTAssertEqual(parsed.keystrokes[2], ParsedTelemetryKeystroke(tMs: 1200, label: "⌘\"", isShortcut: true))
    XCTAssertEqual(clockState.callbacks(), 3)

    // 3) First stop with deleteFile: true DOES delete the file cleanly
    let abortedPath = tempDir.appendingPathComponent("aborted-keys.jsonl").path
    let abortedRecorder = TelemetryRecorder(
      outputPath: abortedPath,
      elapsedMsProvider: { 250 },
      captureRectProvider: { CGRect(x: 0, y: 0, width: 1280, height: 720) },
      pointerSampler: { nil },
      captureKeystrokes: false
    )
    abortedRecorder.start()
    abortedRecorder.recordFormattedKeystroke(label: "⌘C", isShortcut: true)
    abortedRecorder.stop(deleteFile: true)
    XCTAssertFalse(FileManager.default.fileExists(atPath: abortedPath))
  }

  func testWave4TranscodeRequiresVisualCompositorForKeystrokesOnly() {
    let clips = [
      TranscodeClipSpec(id: "clip-1", sourceStartMs: 0, sourceEndMs: 5000, speed: 1.0, mute: false, transitionIn: "none")
    ]
    let rawGlobal = TranscodeGlobalEffectsSpec(
      preset: "raw",
      backdrop: TranscodeBackdropSpec(preset: "none"),
      aspectRatio: "auto",
      cursor: TranscodeCursorSpec(mode: "hidden"),
      keystrokes: nil
    )
    let rawConfig = TranscodeHelperConfig(
      inputPath: "/tmp/in.mp4",
      outputPath: "/tmp/out.mp4",
      format: .mp4Original,
      clips: clips,
      globalEffects: rawGlobal,
      effects: []
    )
    XCTAssertFalse(TranscodeCommand.requiresVisualCompositor(config: rawConfig, clips: clips))

    let disabledKsConfig = TranscodeHelperConfig(
      inputPath: "/tmp/in.mp4",
      outputPath: "/tmp/out.mp4",
      format: .mp4Original,
      clips: clips,
      globalEffects: TranscodeGlobalEffectsSpec(
        preset: "raw",
        backdrop: TranscodeBackdropSpec(preset: "none"),
        aspectRatio: "auto",
        cursor: TranscodeCursorSpec(mode: "hidden"),
        keystrokes: TranscodeKeystrokeSpec(enabled: false, scope: "shortcuts-only", position: "bottom-center")
      ),
      effects: []
    )
    XCTAssertFalse(TranscodeCommand.requiresVisualCompositor(config: disabledKsConfig, clips: clips))

    let enabledKsConfig = TranscodeHelperConfig(
      inputPath: "/tmp/in.mp4",
      outputPath: "/tmp/out.mp4",
      format: .mp4Original,
      clips: clips,
      globalEffects: TranscodeGlobalEffectsSpec(
        preset: "raw",
        backdrop: TranscodeBackdropSpec(preset: "none"),
        aspectRatio: "auto",
        cursor: TranscodeCursorSpec(mode: "hidden"),
        keystrokes: TranscodeKeystrokeSpec(enabled: true, scope: "shortcuts-only", position: "bottom-center")
      ),
      effects: []
    )
    XCTAssertTrue(
      TranscodeCommand.requiresVisualCompositor(config: enabledKsConfig, clips: clips),
      "requiresVisualCompositor MUST return true when global.keystrokes.enabled == true"
    )
  }

  func testWave4VideoEffectsEvaluatorKeystrokesCutIsolationSplitContinuityAndSpeedParity() {
    let jsonl = [
      #"{"t":1800,"k":"key","label":"⌘A","s":true}"#,
      #"{"t":2300,"k":"key","label":"⌘B","s":true}"#,
      #"{"t":2350,"k":"key","label":"x","s":false}"#,
      #"{"t":3800,"k":"key","label":"⌘C","s":true}"#,
      #"{"t":4200,"k":"key","label":"⌘D","s":true}"#,
      #"{"t":6000,"k":"key","label":"⌘E","s":true}"#,
    ].joined(separator: "\n")
    let telemetry = ParsedTelemetry.parseJsonl(jsonl)
    XCTAssertEqual(telemetry.keystrokes.count, 6)

    let stage = VideoEffectsEvaluator.computeStageLayout(
      sourceWidth: 1280,
      sourceHeight: 720,
      backdrop: TranscodeBackdropSpec(preset: "none"),
      aspectRatio: "auto"
    )
    let ksGlobal = TranscodeGlobalEffectsSpec(
      preset: "raw",
      backdrop: TranscodeBackdropSpec(preset: "none"),
      aspectRatio: "auto",
      cursor: TranscodeCursorSpec(mode: "hidden"),
      keystrokes: TranscodeKeystrokeSpec(enabled: true, scope: "shortcuts-only", position: "bottom-center")
    )

    // 1) Trimmed start [2000, 6000]: 1800ms keystroke MUST NOT bleed in at source 2100ms
    let trimmedSegs = VideoEffectsEvaluator.buildTimelineSegments(clips: [
      TranscodeClipSpec(id: "c1", sourceStartMs: 2000, sourceEndMs: 6000, speed: 1.0, mute: false)
    ])
    let trimmedFrame = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 100.0,
      segments: trimmedSegs,
      stage: stage,
      globalEffects: ksGlobal,
      effects: [],
      telemetry: telemetry,
      smoothedTrack: []
    )
    XCTAssertEqual(trimmedFrame.sourceTimeMs, 2100.0, accuracy: 1e-6)
    XCTAssertTrue(trimmedFrame.keystrokes.isEmpty)

    // 2) Zero-gap split [2000, 2500] + [2500, 6000]: 2300ms keystroke MUST carry across seam at source 2600ms
    let splitSegs = VideoEffectsEvaluator.buildTimelineSegments(clips: [
      TranscodeClipSpec(id: "c1", sourceStartMs: 2000, sourceEndMs: 2500, speed: 1.0, mute: false),
      TranscodeClipSpec(id: "c2", sourceStartMs: 2500, sourceEndMs: 6000, speed: 1.0, mute: false),
    ])
    let afterSeam = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 600.0,
      segments: splitSegs,
      stage: stage,
      globalEffects: ksGlobal,
      effects: [],
      telemetry: telemetry,
      smoothedTrack: []
    )
    XCTAssertEqual(afterSeam.sourceTimeMs, 2600.0, accuracy: 1e-6)
    XCTAssertEqual(afterSeam.keystrokes.map(\.label), ["⌘B"])
    XCTAssertEqual(afterSeam.keystrokes[0].alpha, 1.0, accuracy: 1e-6)

    // 3) Cut gap [2000, 2500] + [4000, 6000]: 2300ms & 3800ms MUST NOT bleed into clip 2 at source 4100ms
    let cutSegs = VideoEffectsEvaluator.buildTimelineSegments(clips: [
      TranscodeClipSpec(id: "c1", sourceStartMs: 2000, sourceEndMs: 2500, speed: 1.0, mute: false),
      TranscodeClipSpec(id: "c2", sourceStartMs: 4000, sourceEndMs: 6000, speed: 1.0, mute: false),
    ])
    let afterCut = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 600.0,
      segments: cutSegs,
      stage: stage,
      globalEffects: ksGlobal,
      effects: [],
      telemetry: telemetry,
      smoothedTrack: []
    )
    XCTAssertEqual(afterCut.sourceTimeMs, 4100.0, accuracy: 1e-6)
    XCTAssertTrue(afterCut.keystrokes.isEmpty)

    let insideClip2 = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 800.0,
      segments: cutSegs,
      stage: stage,
      globalEffects: ksGlobal,
      effects: [],
      telemetry: telemetry,
      smoothedTrack: []
    )
    XCTAssertEqual(insideClip2.keystrokes.map(\.label), ["⌘D"])

    // 4) Speed-adjusted hold & fade (2x): 6000ms keystroke held for 1500ms * 2 = 3000ms source time
    let fastSegs = VideoEffectsEvaluator.buildTimelineSegments(clips: [
      TranscodeClipSpec(id: "c-fast", sourceStartMs: 0, sourceEndMs: 12000, speed: 2.0, mute: false)
    ])
    let fastMid = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 3750.0, // source = 7500ms, real age = 750ms
      segments: fastSegs,
      stage: stage,
      globalEffects: ksGlobal,
      effects: [],
      telemetry: telemetry,
      smoothedTrack: []
    )
    XCTAssertEqual(fastMid.keystrokes.map(\.label), ["⌘E"])
    XCTAssertEqual(fastMid.keystrokes[0].alpha, 1.0, accuracy: 1e-6)

    let fastFade = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 4420.0, // source = 8840ms, real age = 1420ms, rem = 80ms => alpha = 80/320 = 0.25
      segments: fastSegs,
      stage: stage,
      globalEffects: ksGlobal,
      effects: [],
      telemetry: telemetry,
      smoothedTrack: []
    )
    XCTAssertEqual(fastFade.keystrokes.count, 1)
    XCTAssertEqual(fastFade.keystrokes[0].alpha, 0.25, accuracy: 1e-6)

    let fastExpired = VideoEffectsEvaluator.evaluateFrame(
      timelineMs: 4500.0, // source = 9000ms, real age = 1500ms => expired
      segments: fastSegs,
      stage: stage,
      globalEffects: ksGlobal,
      effects: [],
      telemetry: telemetry,
      smoothedTrack: []
    )
    XCTAssertTrue(fastExpired.keystrokes.isEmpty)
  }

  func testWave4OcrQrBoundingBoxYFlipAndDeduplication() {
    let mapped = OcrCommand.mapQrCodeDetections([
      // Vision bottom-left (x: 0.1, y: 0.7, w: 0.2, h: 0.2) => top-left y = 1.0 - 0.7 - 0.2 = 0.1
      (payload: "  https://example.com/qr  ", symbology: "VNBarcodeSymbologyQR", boundingBox: CGRect(x: 0.1, y: 0.7, width: 0.2, height: 0.2)),
      // Duplicate after trimming must be dropped
      (payload: "https://example.com/qr", symbology: "VNBarcodeSymbologyQR", boundingBox: CGRect(x: 0.4, y: 0.4, width: 0.1, height: 0.1)),
      // Empty/whitespace or nil payloads must be dropped
      (payload: "   \n  ", symbology: "VNBarcodeSymbologyQR", boundingBox: CGRect(x: 0.2, y: 0.2, width: 0.1, height: 0.1)),
      (payload: nil, symbology: "VNBarcodeSymbologyQR", boundingBox: CGRect(x: 0.2, y: 0.2, width: 0.1, height: 0.1)),
      // Bottom-edge box (y: 0.05, h: 0.15) => top-left y = 1.0 - 0.05 - 0.15 = 0.80
      (payload: "WIFI:S:Studio;;", symbology: "VNBarcodeSymbologyQR", boundingBox: CGRect(x: 0.65, y: 0.05, width: 0.25, height: 0.15)),
    ])

    XCTAssertEqual(mapped.count, 2)
    XCTAssertEqual(mapped[0].payload, "https://example.com/qr")
    XCTAssertEqual(mapped[0].box.x, 0.1, accuracy: 1e-6)
    XCTAssertEqual(mapped[0].box.y, 0.1, accuracy: 1e-6)
    XCTAssertEqual(mapped[0].box.width, 0.2, accuracy: 1e-6)
    XCTAssertEqual(mapped[0].box.height, 0.2, accuracy: 1e-6)

    XCTAssertEqual(mapped[1].payload, "WIFI:S:Studio;;")
    XCTAssertEqual(mapped[1].box.x, 0.65, accuracy: 1e-6)
    XCTAssertEqual(mapped[1].box.y, 0.80, accuracy: 1e-6)
    XCTAssertEqual(mapped[1].box.width, 0.25, accuracy: 1e-6)
    XCTAssertEqual(mapped[1].box.height, 0.15, accuracy: 1e-6)
  }

  func testWave5WindowsCommandEmitsOwnerPidAndPermissionsAccessibility() throws {
    let rect = CGRect(x: 100, y: 120, width: 640, height: 480)
    let rawWindow: [String: Any] = [
      kCGWindowNumber as String: NSNumber(value: 777),
      kCGWindowOwnerName as String: "Cursor",
      kCGWindowName as String: "snap",
      kCGWindowBounds as String: rect.dictionaryRepresentation as NSDictionary,
      kCGWindowLayer as String: NSNumber(value: 0),
      kCGWindowOwnerPID as String: NSNumber(value: 4321),
      kCGWindowAlpha as String: NSNumber(value: 1.0),
      kCGWindowIsOnscreen as String: NSNumber(value: true),
    ]

    let filtered = WindowsCommand.filterWindowList(
      rawList: [rawWindow],
      displayBounds: [CGRect(x: 0, y: 0, width: 1440, height: 900)]
    )
    XCTAssertEqual(filtered.count, 1)
    XCTAssertEqual(filtered[0].windowId, 777)
    XCTAssertEqual(filtered[0].ownerPid, 4321)

    let encoded = try JSONEncoder().encode(filtered[0])
    let decoded = try JSONDecoder().decode(WindowTargetPayload.self, from: encoded)
    XCTAssertEqual(decoded.ownerPid, 4321)

    let perms = PermissionsCommand.query()
    XCTAssertTrue(perms.accessibility == "granted" || perms.accessibility == "denied")
  }

  func testWave5AxElementParseArgsAndFilterDeduplicate() {
    XCTAssertEqual(
      AxElementCommand.parseArgs(["--x", "320.5", "--y", "180.25", "--pid", "4321"]),
      AxElementCommand.ParsedArgs(x: 320.5, y: 180.25, pid: 4321)
    )
    XCTAssertNil(AxElementCommand.parseArgs(["--x", "320", "--y", "180"]))
    XCTAssertNil(AxElementCommand.parseArgs(["--x", "nan", "--y", "180", "--pid", "4321"]))
    XCTAssertNil(AxElementCommand.parseArgs(["--x", "10", "--y", "20", "--pid", "0"]))
    XCTAssertNil(AxElementCommand.parseArgs(["--x", "10", "--y", "20", "--pid", "-5"]))

    let raw: [AxElementCandidatePayload] = [
      // Too small (< 12x12) -> skipped without stopping parent walk
      AxElementCandidatePayload(
        role: "AXStaticText",
        title: "OK",
        bounds: RectPayload(x: 100, y: 100, width: 10, height: 10)
      ),
      // Non-finite -> skipped
      AxElementCandidatePayload(
        role: "AXImage",
        title: "",
        bounds: RectPayload(x: .nan, y: 100, width: 40, height: 40)
      ),
      // Valid leaf control
      AxElementCandidatePayload(
        role: "AXButton",
        title: " Save ",
        bounds: RectPayload(x: 100, y: 100, width: 80, height: 32)
      ),
      // Near-duplicate wrapper (all 4 edges within 3px) -> dropped
      AxElementCandidatePayload(
        role: "AXGroup",
        title: "Wrapper",
        bounds: RectPayload(x: 99, y: 98, width: 82, height: 34)
      ),
      // Distinct parent container -> kept
      AxElementCandidatePayload(
        role: "AXToolbar",
        title: "Actions",
        bounds: RectPayload(x: 80, y: 90, width: 400, height: 52)
      ),
      // AXWindow stops walk -> neither AXWindow nor anything after it is kept
      AxElementCandidatePayload(
        role: "AXWindow",
        title: "Main Window",
        bounds: RectPayload(x: 50, y: 50, width: 900, height: 700)
      ),
      AxElementCandidatePayload(
        role: "AXGroup",
        title: "ShouldNotAppearAfterWindow",
        bounds: RectPayload(x: 40, y: 40, width: 920, height: 720)
      ),
    ]

    let result = AxElementCommand.filterAndDeduplicate(raw)
    XCTAssertEqual(result.count, 2)
    XCTAssertEqual(result[0].role, "AXButton")
    XCTAssertEqual(result[0].title, "Save")
    XCTAssertEqual(result[0].bounds, RectPayload(x: 100, y: 100, width: 80, height: 32))
    XCTAssertEqual(result[1].role, "AXToolbar")
    XCTAssertEqual(result[1].title, "Actions")
    XCTAssertEqual(result[1].bounds, RectPayload(x: 80, y: 90, width: 400, height: 52))
  }

  func testTelemetryRecorderCounterDetectsFastTrackpadTapsEmitsLiveClicksAndRebasesLegacyEpoch() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("snap-telemetry-tap-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let telemetryFile = dir.appendingPathComponent("telemetry.jsonl")
    final class MutableBox: @unchecked Sendable {
      let lock = NSLock()
      var elapsedMs: Int? = 0
      var pointer = TelemetryRecorder.RawPointerSample(
        quartzLocation: CGPoint(x: 200, y: 150),
        leftButtonDown: false,
        rightButtonDown: false,
        leftClickCount: 10,
        rightClickCount: 5
      )
      var liveClicks: [(Int, Double, Double, String)] = []
    }
    let box = MutableBox()

    let recorder = TelemetryRecorder(
      outputPath: telemetryFile.path,
      elapsedMsProvider: { box.lock.withLock { box.elapsedMs } },
      captureRectProvider: { CGRect(x: 100, y: 50, width: 400, height: 200) },
      pointerSampler: { box.lock.withLock { box.pointer } },
      onClick: { t, x, y, button in
        box.lock.withLock { box.liveClicks.append((t, x, y, button)) }
      }
    )
    recorder.start()

    // Tick 0 establishes baseline counters (10 / 5) -> no phantom click
    recorder.sampleNow()

    // Tick 1: fast tap-to-click completed between ticks (buttonDown still false, counter incremented 10 -> 11)
    box.lock.withLock {
      box.elapsedMs = 300
      box.pointer = TelemetryRecorder.RawPointerSample(
        quartzLocation: CGPoint(x: 300, y: 150),
        leftButtonDown: false,
        rightButtonDown: false,
        leftClickCount: 11,
        rightClickCount: 5
      )
    }
    recorder.sampleNow()

    // Tick 2: normal right-click (both rising edge AND counter increment) -> MUST emit exactly once
    box.lock.withLock {
      box.elapsedMs = 600
      box.pointer = TelemetryRecorder.RawPointerSample(
        quartzLocation: CGPoint(x: 340, y: 110),
        leftButtonDown: false,
        rightButtonDown: true,
        leftClickCount: 11,
        rightClickCount: 6
      )
    }
    recorder.sampleNow()

    // Tick 3: paused gap + clicks while paused -> resuming MUST NOT fabricate a click
    box.lock.withLock { box.elapsedMs = nil }
    recorder.sampleNow()
    box.lock.withLock {
      box.elapsedMs = 900
      box.pointer = TelemetryRecorder.RawPointerSample(
        quartzLocation: CGPoint(x: 340, y: 110),
        leftButtonDown: false,
        rightButtonDown: false,
        leftClickCount: 15,
        rightClickCount: 9
      )
    }
    recorder.sampleNow()

    // Tick 4: outside-bounds tap MUST NOT record or emit live click
    box.lock.withLock {
      box.elapsedMs = 1100
      box.pointer = TelemetryRecorder.RawPointerSample(
        quartzLocation: CGPoint(x: 20, y: 20),
        leftButtonDown: false,
        rightButtonDown: false,
        leftClickCount: 16,
        rightClickCount: 9
      )
    }
    recorder.sampleNow()
    recorder.stop()

    let parsed = ParsedTelemetry.load(fromPath: telemetryFile.path)
    XCTAssertEqual(parsed.clicks.count, 2)
    XCTAssertEqual(parsed.clicks[0].tMs, 300, accuracy: 1e-6)
    XCTAssertEqual(parsed.clicks[0].button, "left")
    XCTAssertEqual(parsed.clicks[0].x, 0.5, accuracy: 1e-4)
    XCTAssertEqual(parsed.clicks[0].y, 0.5, accuracy: 1e-4)
    XCTAssertEqual(parsed.clicks[1].tMs, 600, accuracy: 1e-6)
    XCTAssertEqual(parsed.clicks[1].button, "right")

    let emitted = box.lock.withLock { box.liveClicks }
    XCTAssertEqual(emitted.count, 2)
    XCTAssertEqual(emitted[0].0, 300)
    XCTAssertEqual(emitted[0].3, "left")
    XCTAssertEqual(emitted[1].0, 600)
    XCTAssertEqual(emitted[1].3, "right")

    // Legacy epoch-shifted telemetry.jsonl parity with @snap/core
    let legacy = [
      #"{"t":817199138777,"k":"c","x":0.2,"y":0.3,"s":"arrow","in":true}"#,
      #"{"t":817199145195,"k":"click","x":0.55,"y":0.37,"b":"left"}"#,
      #"{"t":817199147694,"k":"c","x":0.66,"y":0.10,"s":"arrow","in":false}"#,
    ].joined(separator: "\n")
    let rebased = ParsedTelemetry.parseJsonl(legacy, maxDurationMs: 9090)
    XCTAssertEqual(rebased.cursorSamples.count, 2)
    XCTAssertEqual(rebased.cursorSamples[0].tMs, 0, accuracy: 1e-6)
    XCTAssertEqual(rebased.clicks.count, 1)
    XCTAssertEqual(rebased.clicks[0].tMs, 6418, accuracy: 1e-6)

    // Follow-cursor camera MUST hold last inside position instead of chasing off-screen clamped edge (y=1.0)
    let followTrack = VideoEffectsEvaluator.buildSmoothedCursorTrack(
      samples: [
        ParsedTelemetryCursorSample(tMs: 1000, x: 0.5, y: 0.4, shape: "arrow", inside: true),
        ParsedTelemetryCursorSample(tMs: 2000, x: 0.66, y: 0.48, shape: "arrow", inside: true),
        ParsedTelemetryCursorSample(tMs: 2400, x: 0.72, y: 1.0, shape: "arrow", inside: false),
      ],
      smoothing: "none",
      clicks: []
    )
    let insideTarget = VideoEffectsEvaluator.sampleFollowCursorTarget(smoothedTrack: followTrack, sourceTimeMs: 2000)
    let exitedTarget = VideoEffectsEvaluator.sampleFollowCursorTarget(smoothedTrack: followTrack, sourceTimeMs: 2800)
    XCTAssertNotNil(insideTarget)
    XCTAssertNotNil(exitedTarget)
    XCTAssertEqual(exitedTarget!.x, insideTarget!.x, accuracy: 1e-4)
    XCTAssertEqual(exitedTarget!.y, insideTarget!.y, accuracy: 1e-4)
  }

  func testCaptureScreenBmpEncodingAndStreamFraming() throws {
    // Construct a 2x2 RGBA CGImage with 4 distinct corner colors:
    // Top-left: Red (255,0,0), Top-right: Green (0,255,0)
    // Bottom-left: Blue (0,0,255), Bottom-right: Yellow (255,255,0)
    let rgba: [UInt8] = [
      255, 0, 0, 255,    0, 255, 0, 255,
      0, 0, 255, 255,    255, 255, 0, 255,
    ]
    let provider = CGDataProvider(data: Data(rgba) as CFData)!
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    let srcImage = CGImage(
      width: 2,
      height: 2,
      bitsPerComponent: 8,
      bitsPerPixel: 32,
      bytesPerRow: 8,
      space: colorSpace,
      bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
      provider: provider,
      decode: nil,
      shouldInterpolate: false,
      intent: .defaultIntent
    )!

    let bmpData = try CaptureScreenCommand.encodeCGImageAsBMP(srcImage)
    XCTAssertEqual(bmpData.count, 54 + 2 * 2 * 4)
    XCTAssertEqual(bmpData[0], 0x42) // 'B'
    XCTAssertEqual(bmpData[1], 0x4D) // 'M'
    XCTAssertEqual(bmpData[54 + 3], 0xFF) // opaque alpha byte on first pixel

    // Roundtrip decode via ImageIO to prove orientation & RGB channels are exact
    let imageSource = CGImageSourceCreateWithData(bmpData as CFData, nil)
    XCTAssertNotNil(imageSource)
    let decoded = CGImageSourceCreateImageAtIndex(imageSource!, 0, nil)
    XCTAssertNotNil(decoded)
    XCTAssertEqual(decoded!.width, 2)
    XCTAssertEqual(decoded!.height, 2)

    var outRgba = [UInt8](repeating: 0, count: 16)
    let readCtx = CGContext(
      data: &outRgba,
      width: 2,
      height: 2,
      bitsPerComponent: 8,
      bytesPerRow: 8,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    readCtx.draw(decoded!, in: CGRect(x: 0, y: 0, width: 2, height: 2))

    // Top-left Red
    XCTAssertEqual(outRgba[0], 255)
    XCTAssertEqual(outRgba[1], 0)
    XCTAssertEqual(outRgba[2], 0)
    // Top-right Green
    XCTAssertEqual(outRgba[4], 0)
    XCTAssertEqual(outRgba[5], 255)
    XCTAssertEqual(outRgba[6], 0)
    // Bottom-left Blue
    XCTAssertEqual(outRgba[8], 0)
    XCTAssertEqual(outRgba[9], 0)
    XCTAssertEqual(outRgba[10], 255)
    // Bottom-right Yellow
    XCTAssertEqual(outRgba[12], 255)
    XCTAssertEqual(outRgba[13], 255)
    XCTAssertEqual(outRgba[14], 0)

    // Verify SNAPCAP1 framing & argument parsers
    let packet = CapturedFramePacket(displayId: 42, physicalWidth: 2, physicalHeight: 2, bmpData: bmpData)
    let stream = CaptureScreenCommand.encodeStream([packet])
    XCTAssertEqual(stream.prefix(8), Data("SNAPCAP1".utf8))
    XCTAssertEqual(stream.count, 12 + 16 + bmpData.count)

    XCTAssertEqual(CaptureScreenCommand.parseDisplayIds(args: ["--display-ids", "1, 42, 99"]), [1, 42, 99])
    let region = CaptureScreenCommand.parseRegionArgs(
      args: ["--display-id", "7", "--x", "10", "--y", "20", "--width", "300", "--height", "200"]
    )
    XCTAssertEqual(region, CaptureScreenCommand.RegionArgs(displayId: 7, x: 10, y: 20, width: 300, height: 200))
    XCTAssertNil(CaptureScreenCommand.parseRegionArgs(args: ["--display-id", "7", "--width", "0"]))
  }
}
