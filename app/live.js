// Live haptics from the microphone, for anything that isn't a prepared song
// (music between sets, unknown songs, applause, the MC).
//  - Low-band spectral flux (≈ 20–150 Hz) → kick-like onsets → one strong hit right away.
//  - Overall loudness above the learned room-noise floor → softer continuous PWM buzz.
// Start from a user gesture (mic permission + vibration + AudioContext all need one).

const POLL_MS = 20;          // analysis rate
const TICK_MS = 100;         // continuous-buzz scheduling rate
const LOW_HZ = [20, 150];    // kick/bass band
const HISTORY = 75;          // ~1.5 s of flux values for the adaptive threshold
const MIN_GAP_MS = 180;      // max ~5 hits/s
const GATE = 0.25;           // loudness below this (0–1 above floor) doesn't vibrate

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
    this.canVibrate = typeof navigator !== 'undefined' && 'vibrate' in navigator;
  }

  /** The open mic track (shared with live captions), or null. */
  get track() {
    return this.stream?.getAudioTracks()[0] || null;
  }

  /** Call synchronously inside a tap handler. Resolves once the mic is live; rejects if denied. */
  async start() {
    this.stop();
    this.running = true;
    // Create/resume the context inside the gesture, before awaiting anything.
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.ctx.resume();
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    } catch (err) {
      this.stop();
      throw err;
    }
    if (!this.running) { this.stop(); return; } // stopped while waiting for permission

    const src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0;
    src.connect(this.analyser);

    const binHz = this.ctx.sampleRate / this.analyser.fftSize;
    this.lowBins = [Math.max(1, Math.floor(LOW_HZ[0] / binHz)), Math.ceil(LOW_HZ[1] / binHz)];
    this.freq = new Float32Array(this.analyser.frequencyBinCount);
    this.time = new Float32Array(this.analyser.fftSize);

    this.prevLow = 0;
    this.flux = [];
    this.lastHit = 0;
    this.hitUntil = 0;
    this.hits = 0;
    this.floor = -60;  // dBFS, learned room noise
    this.ceil = -20;   // dBFS, recent loud level
    this.level = 0;

    this.pollTimer = setInterval(() => this._poll(), POLL_MS);
    this.tickTimer = setInterval(() => this._tick(), TICK_MS);
  }

  stop() {
    this.running = false;
    clearInterval(this.pollTimer);
    clearInterval(this.tickTimer);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close().catch(() => {});
    this.stream = this.ctx = this.analyser = null;
    this.intensity = 0;
    if (this.canVibrate) navigator.vibrate(0);
  }

  _poll() {
    const now = performance.now();

    // Loudness (dBFS) against an adaptive floor/ceiling.
    this.analyser.getFloatTimeDomainData(this.time);
    let sum = 0;
    for (let k = 0; k < this.time.length; k++) sum += this.time[k] * this.time[k];
    const db = 10 * Math.log10(sum / this.time.length + 1e-12);
    this.floor = db < this.floor ? db : this.floor + 0.01;  // drops at once, rises slowly (~0.5 dB/s)
    this.ceil = db > this.ceil ? db : this.ceil - 0.03;     // rises at once, decays (~1.5 dB/s)
    const range = Math.max(12, this.ceil - this.floor);
    const level = Math.min(1, Math.max(0, (db - this.floor - 3) / range));
    this.level = level < GATE ? 0 : level;

    // Kick-like onsets: positive flux of low-band energy above mean + 1.5·std of recent flux.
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

    let hit = 0;
    if (this.flux.length > 25 && f > threshold && f > 0 && this.level > 0 && now - this.lastHit > MIN_GAP_MS) {
      hit = Math.min(1, f / (threshold * 2 || 1));
      this.lastHit = now;
      this.hits++;
      const ms = Math.round(50 + 40 * hit);
      this.hitUntil = now + ms;
      if (this.canVibrate) navigator.vibrate(ms);
    }

    // Visual: hits flash full, loudness glows underneath, smooth release.
    const target = now < this.hitUntil ? 1 : this.level * 0.6;
    this.intensity = Math.max(target, this.intensity * 0.85);
    this.stats = { db, floor: this.floor, ceil: this.ceil, level: this.level, flux: f, threshold, hits: this.hits };
  }

  _tick() {
    // Continuous buzz from loudness, unless a hit is still playing.
    if (!this.canVibrate || performance.now() < this.hitUntil) return;
    const pattern = pwmPattern(this.level * 0.6, TICK_MS + 20, this.pwm);
    navigator.vibrate(pattern.length ? pattern : 0);
  }
}
