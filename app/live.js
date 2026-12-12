// Live haptics from the microphone, for anything that isn't a prepared song
// (music between sets, unknown songs, applause, the MC).
//  - Low-band spectral flux (≈ 30–100 Hz) → kick-like onsets → one strong hit right away.
//  - Overall loudness above the learned room-noise floor → softer continuous PWM buzz.
//  - A simple voice detector (speech-band energy, no beat) calls onSpeech, so live mode can hand
//    the mic to captions: on Android only one recorder gets the mic at a time.
// Call start() first from a user gesture (mic permission + vibration + AudioContext need one);
// later release()/start() cycles reuse the same AudioContext, so they work without a tap.

const POLL_MS = 20;              // analysis rate
const TICK_MS = 100;             // continuous-buzz scheduling rate
const LOW_HZ = [30, 100];        // kick band (kept below most speaking voices)
const VOICE_HZ = [300, 3400];    // speech band
const FULL_HZ = [30, 8000];
const HISTORY = 75;              // ~1.5 s of flux values for the adaptive threshold
const MIN_GAP_MS = 180;          // max ~5 hits/s
const GATE = 0.25;               // loudness below this (0–1 above floor) doesn't vibrate

// Voice detection. Speech: sound present, no beat, and loudness that dips between syllables.
// Music: kick hits and/or a sustained level (bass, pads). A speech-band energy ratio does NOT
// separate them (chords and hats sit in the same band), so it isn't used.
const KICK_DOMINANCE = 1.0;      // a hit needs kick-band power ≥ this × speech-band power (voices fail)
const DIP_WINDOW = 60;           // frames (1.2 s) of loudness history
const DIP_DB = 15;               // speech: max − min loudness in the window above this (holds to ~10 dB SNR)
const VOICE_HOLD_MS = 600;       // this much speech-like sound before onSpeech fires
// Music = a steady beat (≥ BEAT_HITS hits within BEAT_WINDOW_MS). Deep voices cause occasional
// stray hits (measured kick/voice ratio up to ~5 on a male voice), so a single hit isn't enough.
const BEAT_WINDOW_MS = 2000;
const BEAT_HITS = 2;

/** PWM pattern for a constant intensity over durationMs (same rules as the song engine). */
export function pwmPattern(i, durationMs, { slotMs, minOnMs }) {
  if (i <= 0) return [];
  const on = Math.min(slotMs, Math.max(minOnMs, Math.round(i * slotMs)));
  const out = [];
  for (let t = 0; t < durationMs; t += slotMs) out.push(on, slotMs - on);
  out.pop(); // end on a vibrate entry
  return out;
}

export class LiveHaptics {
  /**
   * @param {{slotMs:number, minOnMs:number}} pwm  strength preset (read live, so changes apply at once)
   */
  constructor(pwm) {
    this.pwm = pwm;
    this.running = false;
    this.intensity = 0;  // for the visual pulse (0–1)
    this.stats = {};
    this.onSpeech = null;
    this.canVibrate = typeof navigator !== 'undefined' && 'vibrate' in navigator;
    this.floor = -60;    // dBFS, learned room noise (kept across release/start)
    this.ceil = -20;     // dBFS, recent loud level
  }

  /** The open mic track, or null. */
  get track() {
    return this.stream?.getAudioTracks()[0] || null;
  }

  /** Open the mic and start vibrating. Resolves once the mic is live; rejects if denied. */
  async start() {
    this.release();
    this.running = true;
    // First call happens inside a tap: create the context there and keep it for later cycles.
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    }
    this.ctx.resume();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    } catch (err) {
      this.release();
      throw err;
    }
    if (!this.running) { stream.getTracks().forEach((t) => t.stop()); return; } // released meanwhile
    this.stream = stream;

    this.source = this.ctx.createMediaStreamSource(stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0;
    this.source.connect(this.analyser);

    const binHz = this.ctx.sampleRate / this.analyser.fftSize;
    const bins = ([lo, hi]) => [Math.max(1, Math.floor(lo / binHz)), Math.ceil(hi / binHz)];
    this.lowBins = bins(LOW_HZ);
    this.voiceBins = bins(VOICE_HZ);
    this.fullBins = bins(FULL_HZ);
    this.freq = new Float32Array(this.analyser.frequencyBinCount);
    this.time = new Float32Array(this.analyser.fftSize);

    this.prevLow = 0;
    this.flux = [];
    this.lastHit = 0;
    this.hitUntil = 0;
    this.hits = this.hits || 0;
    this.level = 0;
    this.voiceMs = 0;
    this.dbHist = [];
    this.hitTimes = [];
    this.startedAt = performance.now();

    this.pollTimer = setInterval(() => this._poll(), POLL_MS);
    this.tickTimer = setInterval(() => this._tick(), TICK_MS);
  }

  /** Stop vibrating and free the microphone (for captions). Keeps the AudioContext. */
  release() {
    this.running = false;
    clearInterval(this.pollTimer);
    clearInterval(this.tickTimer);
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = this.source = this.analyser = null;
    this.intensity = 0;
    if (this.canVibrate) navigator.vibrate(0);
  }

  /** Release everything, including the AudioContext (leaving live mode). */
  stop() {
    this.release();
    this.ctx?.close().catch(() => {});
    this.ctx = null;
  }

  _band([a, b]) {
    let e = 0;
    for (let k = a; k <= b; k++) e += 10 ** (this.freq[k] / 10); // power
    return e;
  }

  _poll() {
    if (!this.analyser) return;
    const now = performance.now();

    // Loudness (dBFS) against an adaptive floor/ceiling.
    this.analyser.getFloatTimeDomainData(this.time);
    let sum = 0;
    for (let k = 0; k < this.time.length; k++) sum += this.time[k] * this.time[k];
    const db = 10 * Math.log10(sum / this.time.length + 1e-12);
    // Exact digital silence (stream warming up) must not teach the floor.
    if (db > -100) this.floor = db < this.floor ? db : this.floor + 0.01; // drops at once, rises ~0.5 dB/s
    this.ceil = db > this.ceil ? db : this.ceil - 0.03;     // rises at once, decays (~1.5 dB/s)
    const range = Math.max(12, this.ceil - this.floor);
    const level = Math.min(1, Math.max(0, (db - this.floor - 3) / range));
    this.level = level < GATE ? 0 : level;

    // Kick-like onsets: positive flux of low-band magnitude above mean + 1.5·std of recent flux.
    this.analyser.getFloatFrequencyData(this.freq);
    let low = 0;
    for (let k = this.lowBins[0]; k <= this.lowBins[1]; k++) low += 10 ** (this.freq[k] / 20);
    const f = Math.max(0, low - this.prevLow);
    this.prevLow = low;
    this.flux.push(f);
    if (this.flux.length > HISTORY) this.flux.shift();
    const mean = this.flux.reduce((a, b) => a + b, 0) / this.flux.length;
    const std = Math.sqrt(this.flux.reduce((a, b) => a + (b - mean) ** 2, 0) / this.flux.length);
    const threshold = mean + 1.5 * std;

    const kickPow = this._band(this.lowBins);
    const voicePow = this._band(this.voiceBins);
    const kickLike = kickPow >= KICK_DOMINANCE * voicePow;
    if (this.flux.length > 25 && f > threshold && f > 0 && kickLike && this.level > 0 && now - this.lastHit > MIN_GAP_MS) {
      const hit = Math.min(1, f / (threshold * 2 || 1));
      this.lastHit = now;
      this.hits++;
      this.hitTimes.push(now);
      const ms = Math.round(50 + 40 * hit);
      this.hitUntil = now + ms;
      if (this.canVibrate) navigator.vibrate(ms);
    }

    // Voice detection → onSpeech (after a short settle time so the noise floor is learned).
    if (db > -100) this.dbHist.push(db); // digital zeros right after (re)opening the mic aren't pauses
    if (this.dbHist.length > DIP_WINDOW) this.dbHist.shift();
    const full = this.dbHist.length >= DIP_WINDOW / 2;
    const dip = full ? Math.max(...this.dbHist) - Math.min(...this.dbHist) : 0;
    const voiceRatio = voicePow / (this._band(this.fullBins) || 1); // debug only
    while (this.hitTimes.length && now - this.hitTimes[0] > BEAT_WINDOW_MS) this.hitTimes.shift();
    const beat = this.hitTimes.length >= BEAT_HITS;
    const speechLike = this.level > 0 && dip > DIP_DB && !beat;
    this.voiceMs = speechLike ? this.voiceMs + POLL_MS : Math.max(0, this.voiceMs - POLL_MS / 2);
    // Wait a full beat window after (re)opening the mic: until then a beat can't be confirmed and
    // the gaps between kicks would look like speech.
    if (this.voiceMs >= VOICE_HOLD_MS && now - this.startedAt > BEAT_WINDOW_MS) {
      this.voiceMs = 0;
      this.onSpeech?.();
    }

    // Visual: hits flash full, loudness glows underneath, smooth release.
    const target = now < this.hitUntil ? 1 : this.level * 0.6;
    this.intensity = Math.max(target, this.intensity * 0.85);
    this.stats = { db, floor: this.floor, ceil: this.ceil, level: this.level, flux: f, threshold, hits: this.hits, voiceRatio, dip, voiceMs: this.voiceMs };
  }

  _tick() {
    // Continuous buzz from loudness, unless a hit is still playing.
    if (!this.running || !this.canVibrate || performance.now() < this.hitUntil) return;
    const pattern = pwmPattern(this.level * 0.6, TICK_MS + 20, this.pwm);
    navigator.vibrate(pattern.length ? pattern : 0);
  }
}
