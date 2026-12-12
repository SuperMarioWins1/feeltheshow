// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "FeelHaptics",
    platforms: [.iOS(.v16)],
    products: [
        .library(name: "FeelHaptics", targets: ["FeelHapticsPlugin"])
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor.git", from: "9.0.0")
    ],
    targets: [
        .target(
            name: "FeelHapticsPlugin",
            dependencies: [.product(name: "Capacitor", package: "capacitor")],
            path: "ios/Sources/FeelHapticsPlugin")
    ]
)
