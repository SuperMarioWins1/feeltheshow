// Feel the Show scores → Core Haptics. No Capacitor in here, so it builds and can be tested on its
// own (Core Haptics exists on macOS too). FeelHapticsPlugin.swift is the thin bridge to the app.
//
// Unlike Android's on/off vibrator, Core Haptics has real intensity (0–1) and sharpness
// (0 = dull thud, 1 = crisp tick), so each layer gets its own feel instead of PWM tricks.

import CoreHaptics
import Foundation

/** One score event, as in score.json: start (s), length (ms), intensity 0–1. */
struct ScoreEvent: Decodable {
    let t: Double
    let ms: Double
    let i: Double
}

/** What the app sends: the enabled layers (incl. the synthetic "drop" layer) and a strength gain. */
struct ScoreInput: Decodable {
    let layers: [String: [ScoreEvent]]
    let gain: Double?
}

enum HapticScore {
    /// How a layer feels. `tap`: strength of a transient (click) at the start; `body`: strength of a
    /// continuous buzz for the event's length (0 = none).
    struct Feel {
        let sharpness: Float
        let tap: Float
        let body: Float
    }

    static let feels: [String: Feel] = [
        "kick": Feel(sharpness: 0.30, tap: 1.0, body: 0.70),    // strong dull thump with weight
        "snare": Feel(sharpness: 0.90, tap: 0.90, body: 0),     // short crisp tick
        "bass": Feel(sharpness: 0.10, tap: 0, body: 0.70),      // soft low rumble
        "vocals": Feel(sharpness: 0.50, tap: 0, body: 0.45),    // light texture
        "drop": Feel(sharpness: 0.60, tap: 0.80, body: 1.0),    // build-up pulses, then the long hit
    ]
    /// Anything else (e.g. the navigator.vibrate stand-in): a plain buzz with a soft attack.
    static let plain = Feel(sharpness: 0.50, tap: 0.60, body: 1.0)

    static func events(_ input: ScoreInput) -> [CHHapticEvent] {
        let gain = Float(min(1, max(0.05, input.gain ?? 0.8)))
        var out: [CHHapticEvent] = []
        for (name, list) in input.layers {
            let feel = feels[name] ?? plain
            let sharp = CHHapticEventParameter(parameterID: .hapticSharpness, value: feel.sharpness)
            for e in list where e.t >= 0 && e.i > 0 {
                let i = Float(min(1, e.i)) * gain
                if feel.tap > 0 {
                    out.append(CHHapticEvent(
                        eventType: .hapticTransient,
                        parameters: [CHHapticEventParameter(parameterID: .hapticIntensity, value: i * feel.tap), sharp],
                        relativeTime: e.t))
                }
                if feel.body > 0 && e.ms > 0 {
                    out.append(CHHapticEvent(
                        eventType: .hapticContinuous,
                        parameters: [CHHapticEventParameter(parameterID: .hapticIntensity, value: i * feel.body), sharp],
                        relativeTime: e.t,
                        duration: e.ms / 1000))
                }
            }
        }
        return out.sorted { $0.relativeTime < $1.relativeTime }
    }

    /// nil when there is nothing to feel (Core Haptics rejects empty patterns).
    static func pattern(_ input: ScoreInput) throws -> CHHapticPattern? {
        let list = events(input)
        return list.isEmpty ? nil : try CHHapticPattern(events: list, parameters: [])
    }
}

/// Plays one song score in sync with the app's clock, plus one-shot patterns (test buzz, live hits).
/// Not thread-safe: the plugin calls it from one serial queue.
final class ScorePlayer {
    static var supported: Bool { CHHapticEngine.capabilitiesForHardware().supportsHaptics }

    private var engine: CHHapticEngine?
    private var pattern: CHHapticPattern?
    private var player: CHHapticAdvancedPatternPlayer?
    private var playing = false
    private var shot: CHHapticPatternPlayer?

    private func readyEngine() throws -> CHHapticEngine {
        if let engine {
            try engine.start()
            return engine
        }
        let e = try CHHapticEngine()
        e.playsHapticsOnly = true
        e.isAutoShutdownEnabled = false
        // After a reset (e.g. the app was interrupted) all players are invalid: rebuild them lazily.
        e.resetHandler = { [weak self] in
            self?.engine = nil
            self?.player = nil
            self?.shot = nil
            self?.playing = false
        }
        e.stoppedHandler = { [weak self] _ in
            self?.playing = false
        }
        try e.start()
        engine = e
        return e
    }

    /// New score (song opened, layer toggled, strength changed). Call play(at:) afterwards.
    func setScore(_ input: ScoreInput) throws {
        stop()
        pattern = try HapticScore.pattern(input)
        player = nil
    }

    /// Play from song position `at` seconds (negative: the song starts that much later).
    /// While playing, this just moves the position (nudge / restart).
    func play(at: Double) throws {
        guard let pattern else { return }
        let e = try readyEngine()
        if player == nil {
            player = try e.makeAdvancedPlayer(with: pattern)
            playing = false
        }
        guard let p = player else { return }
        if at < 0 {
            if playing { try p.stop(atTime: CHHapticTimeImmediate) }
            try p.start(atTime: e.currentTime - at)
        } else if playing {
            try p.seek(toOffset: at)
        } else {
            try p.start(atTime: CHHapticTimeImmediate)
            try p.seek(toOffset: at)
        }
        playing = true
    }

    func stop() {
        if playing { try? player?.stop(atTime: CHHapticTimeImmediate) }
        playing = false
    }

    /// Play a short pattern right away, replacing the previous one (navigator.vibrate semantics).
    func playNow(_ input: ScoreInput) throws {
        stopNow()
        guard let pattern = try HapticScore.pattern(input) else { return }
        let e = try readyEngine()
        let p = try e.makePlayer(with: pattern)
        try p.start(atTime: CHHapticTimeImmediate)
        shot = p
    }

    func stopNow() {
        try? shot?.stop(atTime: CHHapticTimeImmediate)
        shot = nil
    }
}
