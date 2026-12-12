// Live haptics from the microphone, for anything that isn't a prepared song
// (music between sets, unknown songs, applause, the MC).
//  - Beat: kick onsets (40–160 Hz flux) feed a beat tracker (tempo from a comb over onset pairs,
//    phase from the onsets). Once it has locked (3 beats in a row), each beat fires on its predicted
//    time, so a kick the mic misses still lands and offbeat bass notes are ignored. Hit strength
//    follows the kick's strength against the last ~8 s, so breakdowns feel lighter than the drop.
//  - Vocals: onsets in the voice band (300–3400 Hz) that are not drum hits → a short, light tap,
//    kept clear of the kicks. Only while there is music (speech alone goes to captions).
//  Tuned offline on a real song through a 120 Hz high-pass (phone mic) against its prepared score:
//  kicks F1 0.64 → 0.84, recall 0.97, ~20 ms after the kick; vocal taps cover ~80% of the sung time.
//  - Low-band spectral flux (≈ 30–100 Hz) → kick-like onsets (also used to recognise music).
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
const BUZZ_SUSTAIN_MS = 300;     // the buzz needs sound this long without a break (applause, not a hit's tail)
const BUZZ_AFTER_HIT_MS = 400;   // and stays off this long after a kick (its echo is part of the hit)
// Beat tracker + vocal taps (see the header). Bands are 48 log-spaced bands from 25 Hz to 10 kHz.
const NBANDS = 48;
const KICK_HZ = [40, 160], HF_HZ = [5000, 10000], VOX_HZ = [300, 3400], SUB_HZ = [40, 90];
const SUB_RATIO = 0.04;          // a kick onset needs 40–90 Hz ≥ this × the voice band: drops most voice
                                 // onsets (a voice has ~0.02) and still passes kicks on a phone mic that
                                 // rolls off below 200–300 Hz
const ONSET_K = 1.5;             // onset: flux above mean + 1.5·std of the last 1.5 s
const STRONG = 2.5 / 1.5;        // an unlocked hit must clear the threshold by this much
const TEMPO_S = [0.4, 1.0];      // beat period searched (60–150 BPM; faster songs lock on the half beat)
const PHASE_WIN = 0.07;          // s: an onset this close to the predicted beat confirms it
const LOCK_BEATS = 3;            // confirmed beats in a row before the tracker drives the hits
// Locked: fire this early. Predicted beats follow the onsets as the phone hears them, so they carry
// the whole delay: mic input (Chrome reports it as the track's latency; Android is often 40–100 ms),
// the analysis window (~20 ms) and the motor spin-up (~20 ms).
const LEAD_BASE_S = 0.04;        // analysis + motor (predicted beats are scheduled to the ms, so no half poll)
const MIC_LATENCY_S = 0.05;      // mic input delay when the browser doesn't report one
const LEAD_S = [0.06, 0.16];     // clamp
const PEAK_DECAY = 0.9983;       // per 20 ms frame: recent kick peak, half-life ~8 s
const KICK_MS = [45, 90];        // hit length from weak to full kick
const KICK_MIN_I = 0.2;          // weaker than this (vs the recent peak): no hit
const VOX_MS = [20, 32];         // vocal tap length (clearly lighter than a kick)
const VOX_GAP_MS = 150;          // at most ~6 taps/s
const VOX_AFTER_KICK_MS = 110;   // no vocal tap right after a kick (the kick must stand out)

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

/** Onset detector: positive flux of a band vector against mean + k·std of its last 75 values. */
class Onset {
  constructor(logScale) { this.log = logScale; this.prev = null; this.hist = []; }
  /** @returns {[number, number]} [flux, threshold] (threshold is Infinity until 0.5 s of history) */
  step(vals) {
    const v = this.log ? vals.map((x) => Math.log1p(this.log * x)) : vals;
    let f = 0;
    if (this.prev) {
      if (this.log) for (let k = 0; k < v.length; k++) f += Math.max(0, v[k] - this.prev[k]);
      else f = Math.max(0, v.reduce((a, b) => a + b, 0) - this.prev.reduce((a, b) => a + b, 0));
    }
    this.prev = v;
    this.hist.push(f);
    if (this.hist.length > HISTORY) this.hist.shift();
    if (this.hist.length <= 25) return [f, Infinity];
    const m = this.hist.reduce((a, b) => a + b, 0) / this.hist.length;
    const sd = Math.sqrt(this.hist.reduce((a, b) => a + (b - m) ** 2, 0) / this.hist.length);
    return [f, m + ONSET_K * sd];
  }
}

/**
 * Beat period from onsets [{t, w}] (s, weight): every pair votes for the periods that divide its
 * distance into 1–4 beats (a comb), so the true beat collects votes from 1, 2, 3 and 4 beats apart
 * while a syncopated bass line (dotted rhythms) doesn't take over.
 */
export function tempoOf(cands) {
  const pairs = [];
  for (let a = 0; a < cands.length; a++) {
    for (let b = a + 1; b < cands.length; b++) pairs.push([cands[b].t - cands[a].t, Math.min(cands[a].w, cands[b].w)]);
  }
  let best = 0, bestScore = 0;
  for (let p = TEMPO_S[0]; p <= TEMPO_S[1] + 1e-9; p += 0.005) {
    let sc = 0;
    for (const [d, w] of pairs) {
      const m = Math.round(d / p);
      if (m < 1 || m > 4) continue;
      const e = Math.abs(d - m * p);
      if (e < 0.03) sc += w * (1 - e / 0.03);
    }
    if (sc > bestScore) { bestScore = sc; best = p; }
  }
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
      this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    }
    this.ctx.resume();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, latency: { ideal: 0 } },
      });
    } catch (err) {
      this.release();
      throw err;
    }
    if (!this.running) { stream.getTracks().forEach((t) => t.stop()); return; } // released meanwhile
    this.stream = stream;
    const micLat = stream.getAudioTracks()[0]?.getSettings?.().latency;
    this.lead = this.leadOverride ?? Math.min(LEAD_S[1], Math.max(LEAD_S[0],
      LEAD_BASE_S + (typeof micLat === 'number' && micLat > 0 ? micLat : MIC_LATENCY_S)));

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

    // 48 log bands (25 Hz–10 kHz) as FFT bin ranges, and which bands make each detector's input.
    const fc = [];
    this.bandBins = [];
    for (let b = 0; b < NBANDS; b++) {
      const lo = 25 * 400 ** (b / NBANDS), hi = 25 * 400 ** ((b + 1) / NBANDS);
      const a = Math.max(1, Math.round(lo / binHz));
      this.bandBins.push([a, Math.max(a, Math.round(hi / binHz) - 1)]);
      fc.push(25 * 400 ** ((b + 0.5) / NBANDS));
    }
    const pickBands = ([lo, hi]) => fc.flatMap((f, b) => (f >= lo && f < hi ? [b] : []));
    this.kickBands = pickBands(KICK_HZ);
    this.hfBands = pickBands(HF_HZ);
    this.voxBands = pickBands(VOX_HZ);
    this.subBands = pickBands(SUB_HZ);
    this.bandMag = new Float32Array(NBANDS);
    this.kickOn = new Onset(0);
    this.hfOn = new Onset(100);
    this.voxOn = new Onset(1000);
    this.tr = { cands: [], P: 0, pend: 0, next: null, conf: 0, miss: 0, confirmed: false, fired: false, peak: 0, beatI: 0.6 };
    this.lastKick = -Infinity;   // ms
    this.lastVox = -Infinity;
    this.layer = 'kick';         // for the visual pulse: what the last tap was

    this.pollTimer = setInterval(() => this._poll(), POLL_MS);
    this.tickTimer = setInterval(() => this._tick(), TICK_MS);
  }

  /** Stop vibrating and free the microphone (for captions). Keeps the AudioContext. */
  release() {
    this.running = false;
    clearInterval(this.pollTimer);
    clearInterval(this.tickTimer);
    clearTimeout(this.beatTimer);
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
    this.loudMs = this.level > 0 ? (this.loudMs || 0) + POLL_MS : 0;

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
      this.lastHit = now;
      this.hitTimes.push(now);   // music recognition only; the hits themselves come from _beat()
    }
    this._beat(now, kickLike);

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
    const target = now < this.hitUntil ? (this.layer === 'vocals' ? 0.55 : 1) : this._buzz() * 2;
    this.intensity = Math.max(target, this.intensity * 0.85);
    this.stats = { db, floor: this.floor, ceil: this.ceil, level: this.level, flux: f, threshold, hits: this.hits, voiceRatio, dip, voiceMs: this.voiceMs, beat: this.beat, periodic: this.periodic, music: this.music, tempo: this.tr.P, locked: this.tr.conf >= LOCK_BEATS && this.tr.miss <= 1, vocal: this.vocalTaps || 0, lead: this.lead };
  }

  _kickMs(i) {
    return Math.round(KICK_MS[0] + (KICK_MS[1] - KICK_MS[0]) * Math.min(1, i));
  }

  /** One vibration now: kick hits and vocal taps share this so they never cut each other off. */
  _tap(now, ms, layer) {
    this.hitUntil = now + ms;
    this.layer = layer;
    if (this.canVibrate) navigator.vibrate(ms);
  }

  /** Beat tracker + vocal taps for this frame (see the header). Runs after the music detector. */
  _beat(now, kickLike) {
    const t = now / 1000, tr = this.tr;
    for (let b = 0; b < NBANDS; b++) {
      const [a, z] = this.bandBins[b];
      let e = 0;
      for (let k = a; k <= z; k++) e += 10 ** (this.freq[k] / 20);
      this.bandMag[b] = e;
    }
    const pick = (bands) => bands.map((b) => this.bandMag[b]);
    const [fl, tl] = this.kickOn.step(pick(this.kickBands));
    const [fh, th] = this.hfOn.step(pick(this.hfBands));
    const [fv, tv] = this.voxOn.step(pick(this.voxBands));
    const loud = this.level > 0;

    tr.peak = Math.max(fl, tr.peak * PEAK_DECAY);
    const sum = (bands) => bands.reduce((acc, b) => acc + this.bandMag[b], 0);
    const cand = loud && fl > tl && sum(this.subBands) >= SUB_RATIO * sum(this.voxBands);
    if (cand && (!tr.cands.length || t - tr.cands[tr.cands.length - 1].t > 0.1)) tr.cands.push({ t, w: fl / tl });
    while (tr.cands.length && t - tr.cands[0].t > 4) tr.cands.shift();
    const locked = tr.conf >= LOCK_BEATS && tr.miss <= 1;
    if (this.frame % 5 === 0 && tr.cands.length >= 6) {
      const p = tempoOf(tr.cands);
      if (p && !tr.P) tr.P = p;
      else if (p && Math.abs(p - tr.P) / tr.P < 0.06) { tr.P = 0.85 * tr.P + 0.15 * p; tr.pend = 0; }
      else if (p && !locked) {           // a new tempo must show up twice in a row
        if (tr.pend && Math.abs(p - tr.pend) / tr.pend < 0.03) { tr.P = p; tr.pend = 0; } else tr.pend = p;
      }
    }
    // A predicted beat whose window passed without an onset: one miss is bridged, two drop the lock.
    if (tr.P && tr.next !== null && t > tr.next + PHASE_WIN) {
      if (!tr.confirmed) { tr.miss++; if (tr.miss > 1) tr.conf = 0; }
      tr.next += tr.P; tr.confirmed = false; tr.fired = false;
    }
    let kick = 0; // intensity of a hit to play now, 0 = none
    // Predicted beat, only while the last one was heard (a missed beat isn't filled in, so nothing
    // plays on after the music stops). If it falls before the next frame, schedule it to the
    // millisecond instead of waiting for the frame (frames are 20 ms apart).
    const fireAt = tr.next === null ? Infinity : tr.next - this.lead;
    if (locked && tr.miss === 0 && !tr.fired && t + POLL_MS / 1000 > fireAt && now - this.lastKick > 200) {
      tr.fired = true;
      const i = tr.beatI, wait = Math.max(0, (fireAt - t) * 1000);
      clearTimeout(this.beatTimer);
      if (wait < 2) kick = i;
      else {
        this.beatTimer = setTimeout(() => {
          if (!this.running) return;
          const n = performance.now();
          if (i >= KICK_MIN_I) { this.lastKick = n; this.hits++; this._tap(n, this._kickMs(i), 'kick'); }
        }, wait);
      }
    }
    if (cand) {
      const strength = Math.min(1, fl / (0.6 * tr.peak + 1e-12));
      if (tr.P && tr.next !== null && Math.abs(t - tr.next) <= PHASE_WIN) {
        if (!tr.confirmed) {
          tr.confirmed = true; tr.conf++; tr.miss = 0; tr.next += 0.3 * (t - tr.next);
          tr.beatI = 0.6 * tr.beatI + 0.4 * strength;
          if (!tr.fired && now - this.lastKick > 120) { tr.fired = true; kick = strength; }
        }
      } else if (!tr.P || tr.next === null || (!locked && fl > STRONG * tl)) {
        tr.next = t; tr.confirmed = true; tr.conf = Math.max(tr.conf, 1);
        if (fl > STRONG * tl && kickLike && now - this.lastKick > 150) kick = strength; // before the lock: only clear kicks
      }
    }
    if (kick >= KICK_MIN_I) {
      this.lastKick = now;
      this.hits++;
      this._tap(now, this._kickMs(kick), 'kick');
      return;
    }
    // Vocals: a voice-band onset that isn't a drum hit, while there is music, clear of the kicks.
    const drum = fl > tl || fh > th;
    if (this.music && loud && fv > tv && !drum && now - this.lastVox > VOX_GAP_MS
        && now - this.lastKick > VOX_AFTER_KICK_MS && now > this.hitUntil) {
      this.lastVox = now;
      this.vocalTaps = (this.vocalTaps || 0) + 1;
      const vi = Math.min(1, fv / (tv * 2));
      this._tap(now, Math.round(VOX_MS[0] + (VOX_MS[1] - VOX_MS[0]) * vi), 'vocals');
    }
  }

  /** Continuous buzz: none while there's a beat (the kicks must stand out), soft otherwise. */
  _buzz() {
    if (this.music || this.loudMs < BUZZ_SUSTAIN_MS || performance.now() - this.lastKick < BUZZ_AFTER_HIT_MS) return 0;
    return Math.min(BUZZ_MAX, this.level * 0.6);
  }

  _tick() {
    // Continuous buzz from loudness, unless a hit is still playing.
    if (!this.running || !this.canVibrate || performance.now() < this.hitUntil) return;
    const pattern = pwmPattern(this._buzz(), TICK_MS + 20, this.pwm);
    navigator.vibrate(pattern.length ? pattern : 0);
  }
}
