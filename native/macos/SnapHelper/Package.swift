// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "SnapHelper",
  platforms: [
    .macOS(.v13),
  ],
  products: [
    .library(name: "SnapHelperCore", targets: ["SnapHelperCore"]),
    .executable(name: "snap-helper", targets: ["snap-helper"]),
  ],
  targets: [
    .target(
      name: "SnapHelperCore",
      path: "Sources/SnapHelper/Core",
      swiftSettings: [
        .swiftLanguageMode(.v5),
      ],
      linkerSettings: [
        .linkedFramework("AppKit"),
        .linkedFramework("ApplicationServices"),
        .linkedFramework("AVFoundation"),
        .linkedFramework("CoreAudio"),
        .linkedFramework("CoreGraphics"),
        .linkedFramework("CoreImage"),
        .linkedFramework("CoreMedia"),
        .linkedFramework("CoreVideo"),
        .linkedFramework("ImageIO"),
        .linkedFramework("Metal"),
        .linkedFramework("ScreenCaptureKit"),
        .linkedFramework("UniformTypeIdentifiers"),
        .linkedFramework("VideoToolbox"),
        .linkedFramework("Vision"),
      ]
    ),
    .executableTarget(
      name: "snap-helper",
      dependencies: ["SnapHelperCore"],
      path: "Sources/SnapHelper/CLI",
      swiftSettings: [
        .swiftLanguageMode(.v5),
      ]
    ),
    .testTarget(
      name: "SnapHelperTests",
      dependencies: ["SnapHelperCore"],
      swiftSettings: [
        .swiftLanguageMode(.v5),
      ]
    ),
  ]
)
