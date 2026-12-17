import Foundation
import Vision

public enum OcrCommandError: LocalizedError {
  case fileNotFound(String)
  case visionFailed(String)

  public var errorDescription: String? {
    switch self {
    case let .fileNotFound(path):
      return "Image file not found: \(path)"
    case let .visionFailed(detail):
      return "Vision OCR failed: \(detail)"
    }
  }
}

public enum OcrCommand {
  public static func recognize(imagePath: String) throws -> OcrResponsePayload {
    let url = URL(fileURLWithPath: imagePath)
    guard FileManager.default.fileExists(atPath: url.path) else {
      throw OcrCommandError.fileNotFound(imagePath)
    }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    if #available(macOS 13.0, *) {
      request.automaticallyDetectsLanguage = true
    }
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]

    let barcodeRequest = VNDetectBarcodesRequest()
    barcodeRequest.symbologies = [.qr, .aztec, .pdf417, .dataMatrix, .ean13, .code128]

    let handler = VNImageRequestHandler(url: url, options: [:])
    do {
      try handler.perform([request, barcodeRequest])
    } catch {
      throw OcrCommandError.visionFailed(error.localizedDescription)
    }

    let observations = request.results ?? []
    var lines: [OcrLinePayload] = []
    lines.reserveCapacity(observations.count)

    for observation in observations {
      guard let candidate = observation.topCandidates(1).first else {
        continue
      }
      let text = candidate.string
      if text.isEmpty {
        continue
      }
      let rect = observation.boundingBox
      let topLeftY = clampFinite01(1.0 - Double(rect.origin.y) - Double(rect.size.height))
      let box = RectPayload(
        x: clampFinite01(Double(rect.origin.x)),
        y: topLeftY,
        width: clampFinite01(Double(rect.size.width)),
        height: clampFinite01(Double(rect.size.height))
      )
      lines.append(
        OcrLinePayload(
          text: text,
          box: box,
          confidence: Double(candidate.confidence)
        )
      )
    }

    let qrCodes = Self.mapQrCodeDetections(
      (barcodeRequest.results ?? []).map { barcode in
        (
          payload: barcode.payloadStringValue,
          symbology: barcode.symbology.rawValue,
          boundingBox: barcode.boundingBox
        )
      }
    )

    return OcrResponsePayload(lines: lines, qrCodes: qrCodes.isEmpty ? nil : qrCodes)
  }

  internal static func mapQrCodeDetections(
    _ detections: [(payload: String?, symbology: String, boundingBox: CGRect)]
  ) -> [QrCodePayload] {
    var qrCodes: [QrCodePayload] = []
    var seenPayloads: Set<String> = []
    for barcode in detections {
      guard let rawPayload = barcode.payload?.trimmingCharacters(in: .whitespacesAndNewlines),
            !rawPayload.isEmpty,
            !seenPayloads.contains(rawPayload)
      else {
        continue
      }
      seenPayloads.insert(rawPayload)
      let rect = barcode.boundingBox
      let topLeftY = clampFinite01(1.0 - Double(rect.origin.y) - Double(rect.size.height))
      let box = RectPayload(
        x: clampFinite01(Double(rect.origin.x)),
        y: topLeftY,
        width: clampFinite01(Double(rect.size.width)),
        height: clampFinite01(Double(rect.size.height))
      )
      qrCodes.append(
        QrCodePayload(
          payload: rawPayload,
          symbology: barcode.symbology,
          box: box
        )
      )
    }
    return qrCodes
  }
}
