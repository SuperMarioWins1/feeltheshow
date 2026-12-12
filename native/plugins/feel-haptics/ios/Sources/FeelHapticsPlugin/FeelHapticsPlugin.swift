// Capacitor bridge for the iOS app. The web app calls it through
// window.Capacitor.nativePromise('FeelHaptics', method, options) (see app/native.js).
// All haptics logic lives in HapticScore.swift.

import AVFoundation
import Capacitor
import Foundation
#if os(iOS)
import UIKit
#endif

@objc(FeelHapticsPlugin)
public class FeelHapticsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "FeelHapticsPlugin"
    public let jsName = "FeelHaptics"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isSupported", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setScore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playNow", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopNow", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keepAwake", returnType: CAPPluginReturnPromise),
    ]

    private let player = ScorePlayer()
    private let queue = DispatchQueue(label: "feeltheshow.haptics")  // ScorePlayer is not thread-safe

    override public func load() {
        // iOS silences haptics while the app records audio unless this is allowed. Live mode keeps
        // the mic open, so without it the phone would never vibrate there.
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(true)
        #endif
    }

    private func decode(_ call: CAPPluginCall) -> ScoreInput? {
        guard let json = call.getString("json"), let data = json.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(ScoreInput.self, from: data)
    }

    /// Runs `work` on the haptics queue and settles the call with its outcome.
    private func run(_ call: CAPPluginCall, _ work: @escaping () throws -> Void) {
        queue.async {
            do {
                try work()
                call.resolve()
            } catch {
                call.reject("Haptics failed: \(error.localizedDescription)")
            }
        }
    }

    @objc public func isSupported(_ call: CAPPluginCall) {
        call.resolve(["supported": ScorePlayer.supported])
    }

    /// { json: '{"layers": {"kick": [{t, ms, i}], ...}, "gain": 0.8}' }
    @objc public func setScore(_ call: CAPPluginCall) {
        guard let input = decode(call) else { return call.reject("setScore needs a json score") }
        run(call) { try self.player.setScore(input) }
    }

    /// { at: song position in seconds }
    @objc public func play(_ call: CAPPluginCall) {
        let at = call.getDouble("at") ?? 0
        run(call) { try self.player.play(at: at) }
    }

    @objc public func stop(_ call: CAPPluginCall) {
        run(call) { self.player.stop() }
    }

    /// Same json format as setScore; plays immediately, replacing the previous one-shot.
    @objc public func playNow(_ call: CAPPluginCall) {
        guard let input = decode(call) else { return call.reject("playNow needs a json score") }
        run(call) { try self.player.playNow(input) }
    }

    @objc public func stopNow(_ call: CAPPluginCall) {
        run(call) { self.player.stopNow() }
    }

    /// { on: true } keeps the screen on during a song or Live mode (the web Wake Lock API may be missing).
    @objc public func keepAwake(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        DispatchQueue.main.async {
            #if os(iOS)
            UIApplication.shared.isIdleTimerDisabled = on
            #endif
            call.resolve()
        }
    }
}
