// Live haptics from the microphone, for anything that isn't a prepared song
// (music between sets, unknown songs, applause, the MC).
//  - Low-band spectral flux (≈ 30–100 Hz) → kick-like onsets → one strong hit right away.
//  - "Music" = evenly spaced hits OR a periodic full-band onset pattern (autocorrelation). While
//    there is music the continuous buzz is off, so each kick stands out.
//  - No music: soft continuous PWM buzz from loudness (applause, ambient), capped at 0.3.
//  - Voice detector (loudness dips between syllables, no music) calls onSpeech, so live mode can
//    hand the mic to captions: on Android only one recorder gets the mic at a time.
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
// Through a phone mic, vocals and synths are usually louder than the kick, so the kick band only
// has to reach a tenth of the speech band. Voices then make low-band hits too, which is why a beat
// is recognised by its rhythm (evenly spaced hits), not by the hit count.
const KICK_DOMINANCE = 0.1;      // a hit needs kick-band power ≥ this × speech-band power
const DIP_WINDOW = 60;           // frames (1.2 s) of loudness history
const DIP_DB = 10;               // speech: max − min loudness in the window above this (crowd noise fills the gaps)
const VOICE_HOLD_MS = 600;       // this much speech-like sound before onSpeech fires
const BEAT_WINDOW_MS = 2000;     // hits looked at to decide "beat"
const BEAT_CV = 0.2;             // beat: spread of the gaps below this share of the typical gap
const BEAT_GAP_S = [0.25, 1.5];  // typical gap of a beat (40–240 BPM, incl. half-time)
const OFFBEAT = 0.6;             // with a beat, ignore hits sooner than this × beat gap (offbeat bass)
// Periodicity: music repeats every beat, speech and crowd noise don't. Autocorrelation of the
// full-band onset strength over the last 3 s, minus its 0.5 s moving average (slow crowd swells
// otherwise correlate with themselves); a lag only counts if it also repeats at twice the lag.
// Catches beats the kick hits miss. Tuned on real songs vs voices + crowd noise.
const PERIOD_FRAMES = 150;       // 3 s of 20 ms frames
const PERIOD_LAGS = [13, 38];    // 0.26–0.76 s (80–230 BPM, or the half beat)
const PERIOD_DETREND = 12;       // ± frames of the moving average removed first (0.5 s)
const PERIOD_MIN = 0.15;         // score above this = periodic (music ~0.3–0.5, speech ≤ ~0.1)
const PERIOD_HOLD_MS = 1000;     // stay "music" this long after the last periodic frame
const PERIOD_EVERY = 5;          // compute every 5th frame (100 ms)
const BUZZ_MAX = 0.3;            // continuous buzz cap (no beat: applause, ambient)

/**
 * Is this a beat? Hits (ms timestamps) evenly spaced: kicks are regular, syllables aren't.
 * One missed kick (a gap of ~2 beats) is split in two instead of breaking the beat.
 * @returns {number} the beat gap in ms, or 0 for "no beat"
 */
export function beatGap(hitTimes) {
  const raw = hitTimes.slice(1).map((t, k) => t - hitTimes[k]);
  if (raw.length < 2) return 0;
  const sorted = [...raw].sort((a, b) => a - b);
  const typical = sorted[Math.floor(sorted.length / 2)];
  const gaps = raw.flatMap((g) => (Math.abs(g / typical - 2) < 0.3 ? [g / 2, g / 2] : [g]));
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length);
  const inRange = mean >= BEAT_GAP_S[0] * 1000 && mean <= BEAT_GAP_S[1] * 1000;
  return inRange && sd < BEAT_CV * mean ? mean : 0;
}

/** PWM pattern for a constant intensity over durationMs (same rules as the song engine). */
export function pwmPattern(i, durationMs, { slotMs, minOnMs }) {
  if (i <= 0) return [];
  const on = Math.min(slotMs, Math.max(minOnMs, Math.round(i * slotMs)));
  const out = [];
  for (let t = 0; t < durationMs; t += slotMs) out.push(on, slotMs - on);
  out.pop(); // end on a vibrate entry
  return out;
}

/** Periodicity score of an onset-strength history (see PERIOD_*). */
export function periodicity(raw) {
  const n = raw.length;
  const x = raw.map((v, i) => {
    const a = Math.max(0, i - PERIOD_DETREND), b = Math.min(n, i + PERIOD_DETREND + 1);
    let m = 0;
    for (let j = a; j < b; j++) m += raw[j];
    return v - m / (b - a);
  });
  let mean = 0;
  for (const v of x) mean += v;
  mean /= n;
  const s = x.map((v) => v - mean);
  let d = 0;
  for (const v of s) d += v * v;
  if (d <= 0) return 0;
  const ac = (k) => {
    let a = 0;
    for (let i = 0; i + k < n; i++) a += s[i] * s[i + k];
    return a / d;
  };
  let best = 0;
  for (let k = PERIOD_LAGS[0]; k <= PERIOD_LAGS[1]; k++) best = Math.max(best, Math.min(ac(k), ac(2 * k)));
  return best;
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
    this.beat = 0;       // current beat gap in ms, 0 = no beat
    this.onsets = [];    // full-band onset strength, for periodicity
    this.prevSpec = null;
    this.periodic = 0;
    this.periodicAt = -Infinity;
    this.frame = 0;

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

    // Full-band onset strength: positive change of compressed magnitude per bin (like the pipeline).
    const [fa, fb] = this.fullBins;
    if (!this.prevSpec) this.prevSpec = new Float32Array(fb - fa + 1);
    let onset = 0;
    for (let k = fa; k <= fb; k++) {
      const v = Math.log1p(1000 * 10 ** (this.freq[k] / 20));
      const dv = v - this.prevSpec[k - fa];
      if (dv > 0) onset += dv;
      this.prevSpec[k - fa] = v;
    }
    this.onsets.push(onset);
    if (this.onsets.length > PERIOD_FRAMES) this.onsets.shift();
    if (++this.frame % PERIOD_EVERY === 0 && this.onsets.length === PERIOD_FRAMES) {
      this.periodic = periodicity(this.onsets);
      if (this.periodic > PERIOD_MIN) this.periodicAt = now;
    }

    const kickPow = this._band(this.lowBins);
    const voicePow = this._band(this.voiceBins);
    const kickLike = kickPow >= KICK_DOMINANCE * voicePow;
    const minGap = this.beat ? Math.max(MIN_GAP_MS, OFFBEAT * this.beat) : MIN_GAP_MS;
    if (this.flux.length > 25 && f > threshold && f > 0 && kickLike && this.level > 0 && now - this.lastHit > minGap) {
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
    this.beat = beatGap(this.hitTimes);
    this.music = this.beat > 0 || now - this.periodicAt < PERIOD_HOLD_MS;
    const speechLike = this.level > 0 && dip > DIP_DB && !this.music;
    // Count only once the periodicity history is full after (re)opening the mic (3 s): until then
    // music can't be confirmed and the gaps between kicks would look like speech.
    const ready = this.onsets.length === PERIOD_FRAMES;
    this.voiceMs = ready && speechLike ? this.voiceMs + POLL_MS : Math.max(0, this.voiceMs - POLL_MS / 2);
    if (this.voiceMs >= VOICE_HOLD_MS) {
      this.voiceMs = 0;
      this.onSpeech?.();
    }

    // Visual: hits flash full, loudness glows underneath, smooth release.
    const target = now < this.hitUntil ? 1 : this._buzz() * 2;
    this.intensity = Math.max(target, this.intensity * 0.85);
    this.stats = { db, floor: this.floor, ceil: this.ceil, level: this.level, flux: f, threshold, hits: this.hits, voiceRatio, dip, voiceMs: this.voiceMs, beat: this.beat, periodic: this.periodic, music: this.music };
  }

  /** Continuous buzz: none while there's a beat (the kicks must stand out), soft otherwise. */
  _buzz() {
    return this.music ? 0 : Math.min(BUZZ_MAX, this.level * 0.6);
  }

  _tick() {
    // Continuous buzz from loudness, unless a hit is still playing.
    if (!this.running || !this.canVibrate || performance.now() < this.hitUntil) return;
    const pattern = pwmPattern(this._buzz(), TICK_MS + 20, this.pwm);
    navigator.vibrate(pattern.length ? pattern : 0);
  }
}
