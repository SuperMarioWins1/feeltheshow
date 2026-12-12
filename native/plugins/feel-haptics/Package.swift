// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "FeelHaptics",
    platforms: [.iOS(.v16)],
    products: [
        .library(name: "FeelHaptics", targets: ["FeelHapticsPlugin"])
    ],
    dependencies: [
        .package(name: "capacitor-ios", path: "../../ios/App/CapApp-SPM/symlinks/capacitor-ios")
    ],
    targets: [
        .target(
            name: "FeelHapticsPlugin",
            dependencies: [.product(name: "Capacitor", package: "capacitor-ios")],
            path: "ios/Sources/FeelHapticsPlugin")
    ]
)
