// PWM haptic engine. Android's navigator.vibrate is on/off only, so intensity is
// faked by pulsing inside 20 ms slots: on-time ≈ i * 20 ms (min 4 ms).
// navigator.vibrate() replaces the running pattern, so we schedule rolling windows
// of WINDOW_S seconds and rebuild them every REBUILD_S seconds from the song position.

import { nativeHaptics } from './native.js?v=__V__';

export const SLOT_MS = 20;
export const MIN_ON_MS = 4;

// Many phone motors can't render the 4 ms pulses of the documented PWM ('fine'),
// so longer slots / minimum pulses are offered as user-selectable strengths.
// gain: the same three settings in the apps, where the plugin has real intensity (no PWM).
export const STRENGTHS = {
  fine: { slotMs: 20, minOnMs: 4, gain: 0.55 },
  normal: { slotMs: 40, minOnMs: 16, gain: 0.8 },
  strong: { slotMs: 60, minOnMs: 35, gain: 1 },
};

/** ~2 s song-like sample layers (kicks, snare, bass) to feel a strength setting. */
export function sampleLayers() {
  const kick = [0, 0.5, 1, 1.5].map((t) => ({ t, ms: 70, i: 1 }));
  const snare = [0.5, 1.5].map((t) => ({ t: t + 0.25, ms: 25, i: 0.8 }));
  const bass = [];
  for (let t = 0.25; t < 2; t += 0.5) {
    for (let k = 0; k < 3; k++) bass.push({ t: t + k * 0.05, ms: 50, i: 0.5 - k * 0.15 });
  }
  return { kick, snare, bass };
}

/** The sample as an Android vibrate pattern at the given strength. */
export function samplePattern(pwm) {
  const sample = prepareScore({ duration: 2, layers: sampleLayers(), drops: [] });
  return buildPattern(sample, 0, 2, new Set(LAYERS), pwm);
}
export const WINDOW_S = 1.5;
export const REBUILD_S = 1.2;
// Chrome truncates vibrate() patterns longer than 99 entries.
export const MAX_PATTERN = 99;

/** Cap a pattern at MAX_PATTERN entries (ending on a vibrate entry); returns [pattern, coveredMs]. */
export function capPattern(pattern) {
  const p = pattern.length > MAX_PATTERN ? pattern.slice(0, MAX_PATTERN) : pattern;
  return [p, p.reduce((a, b) => a + b, 0)];
}

// Priority order when events overlap. 'drop' (build-up + drop hit) is synthetic and always on top.
export const LAYERS = ['kick', 'snare', 'bass', 'vocals'];
const PRIORITY = ['drop', ...LAYERS];
const DUCK_S = 0.06;                      // bass/vocals stay off this long after a kick/snare starts
const DUCKERS = ['kick', 'snare'];
const DUCKED = new Set(['bass', 'vocals']);

const BUILDUP_S = 4;

/** Build-up pulses accelerating over ~4 s, then one long hit on the drop. */
export function buildupEvents(drops) {
  const out = [];
  for (const d of drops || []) {
    let t = Math.max(0, d - BUILDUP_S);
    let gap = 0.5;
    while (t < d - 0.06) {
      const progress = 1 - (d - t) / BUILDUP_S; // 0 → 1
      out.push({ t, ms: Math.round(Math.min(60, gap * 500)), i: 0.4 + 0.6 * progress });
      t += gap;
      gap = Math.max(0.08, gap * 0.85);
    }
    out.push({ t: d, ms: 600, i: 1 });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Normalise a score.json into sorted per-layer event arrays (incl. the synthetic 'drop' layer). */
export function prepareScore(score) {
  const layers = {};
  for (const name of LAYERS) {
    layers[name] = [...(score.layers?.[name] || [])].sort((a, b) => a.t - b.t);
  }
  layers.drop = buildupEvents(score.drops);
  return { ...score, layers };
}

// Index of the last event with e.t <= t, or -1.
function lastStartingBefore(events, t) {
  let lo = 0, hi = events.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function activeEvent(events, t) {
  // Check the last two starters: covers short overlaps inside one layer.
  const idx = lastStartingBefore(events, t);
  for (let k = idx; k >= 0 && k >= idx - 1; k--) {
    const e = events[k];
    if (t < e.t + e.ms / 1000) return e;
  }
  return null;
}

/** True if an enabled kick or snare started less than DUCK_S before t. */
function justHit(prepared, t, enabled) {
  for (const name of DUCKERS) {
    if (!enabled.has(name)) continue;
    const events = prepared.layers[name];
    const idx = lastStartingBefore(events, t);
    if (idx >= 0 && t - events[idx].t < DUCK_S) return true;
  }
  return false;
}

/**
 * Intensity at song time t, honouring layer priority. Bass and vocals are
 * ducked for DUCK_S after each kick/snare start so the hit stays a clean, separate tap.
 * @returns {{i:number, layer:string|null}}
 */
export function intensityAt(prepared, t, enabled) {
  if (t < 0 || t > prepared.duration) return { i: 0, layer: null };
  const ducked = justHit(prepared, t, enabled);
  for (const name of PRIORITY) {
    if (name !== 'drop' && !enabled.has(name)) continue;
    if (ducked && DUCKED.has(name)) continue;
    const e = activeEvent(prepared.layers[name], t);
    if (e && e.i > 0) return { i: Math.min(1, e.i), layer: name };
  }
  return { i: 0, layer: null };
}

/** Every layer active at t (used for the on-screen indicators, ignores priority). */
export function activeLayers(prepared, t, enabled) {
  const out = [];
  for (const name of PRIORITY) {
    if (name !== 'drop' && !enabled.has(name)) continue;
    if (activeEvent(prepared.layers[name], t)) out.push(name);
  }
  return out;
}

/**
 * Build a navigator.vibrate pattern ([on, off, on, off, ...] ms) covering
 * [startPos, startPos + durationS) of the song.
 */
export function buildPattern(prepared, startPos, durationS, enabled, { slotMs = SLOT_MS, minOnMs = MIN_ON_MS } = {}) {
  const slots = Math.ceil((durationS * 1000) / slotMs);
  const pattern = [];
  let curOn = true; // pattern[0] is always a vibrate segment
  let acc = 0;
  const push = (isOn, ms) => {
    if (ms <= 0) return;
    if (isOn === curOn) { acc += ms; return; }
    pattern.push(acc);
    curOn = isOn;
    acc = ms;
  };
  for (let k = 0; k < slots; k++) {
    // Strongest intensity anywhere in the slot (5 ms steps), so short hits never fall between samples.
    let i = 0;
    for (let ms = 0; ms < slotMs; ms += 5) {
      i = Math.max(i, intensityAt(prepared, startPos + (k * slotMs + ms) / 1000, enabled).i);
    }
    const on = i > 0 ? Math.min(slotMs, Math.max(minOnMs, Math.round(i * slotMs))) : 0;
    push(true, on);
    push(false, slotMs - on);
  }
  pattern.push(acc);
  // Trailing pause is pointless; an all-silent window collapses to [].
  if (pattern.length % 2 === 0) pattern.pop();
  if (pattern.length === 1 && pattern[0] === 0) return [];
  return pattern;
}

/** Drives navigator.vibrate from a clock. Call start() from a user gesture. */
export class HapticEngine {
  /**
   * @param {object} prepared  result of prepareScore()
   * @param {() => number} clock  current song position in seconds
   * @param {Set<string>} enabled  enabled layer names (mutated by the UI)
   * @param {{slotMs?:number, minOnMs?:number}} pwm  PWM tuning (defaults: SLOT_MS / MIN_ON_MS)
   */
  constructor(prepared, clock, enabled, pwm = STRENGTHS.normal) {
    this.pwm = pwm;
    this.prepared = prepared;
    this.clock = clock;
    this.enabled = enabled;
    this.timer = null;
    this.lastPattern = [];
    this.lastBuiltAt = 0;
    this.supported = typeof navigator !== 'undefined' && 'vibrate' in navigator;
  }

  start() {
    this.stop();
    this.running = true;
    if (nativeHaptics) return this._nativePlay(true);
    this._tick();
  }

  /** Rebuild immediately (after a nudge, re-sync or layer toggle). */
  refresh() {
    if (!this.running) return;
    if (nativeHaptics) return this._nativePlay(false);
    clearTimeout(this.timer);
    this._tick();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = null;
    if (nativeHaptics) return void nativeHaptics.stop();
    if (this.supported) navigator.vibrate(0);
  }

  /**
   * Apps: the plugin plays the whole score itself (Core Haptics / Android service), so there are no windows to
   * rebuild. The score is re-sent only when the layers or the strength change; otherwise this
   * just moves the plugin to the current song position (start, nudge, restart).
   */
  async _nativePlay(force) {
    const names = ['drop', ...LAYERS.filter((n) => this.enabled.has(n))];
    const gain = this.pwm.gain ?? STRENGTHS.normal.gain;
    const key = `${names.join()}|${gain}`;
    if (force || key !== this.nativeKey) {
      this.nativeKey = key;
      const layers = Object.fromEntries(names.map((n) => [n, this.prepared.layers[n] || []]));
      await nativeHaptics.setScore(layers, gain);
    }
    if (this.running) await nativeHaptics.play(this.clock());
  }

  _tick() {
    const pos = this.clock();
    this.lastBuiltAt = pos;
    const [pattern, coveredMs] = capPattern(buildPattern(this.prepared, pos, WINDOW_S, this.enabled, this.pwm));
    this.lastPattern = pattern;
    // vibrate() returns false when Chrome refuses (no user tap yet, bad pattern...).
    if (this.supported) this.lastResult = navigator.vibrate(pattern.length ? pattern : 0);
    // A capped pattern covers less than the window: rebuild before it runs out.
    const capped = pattern.length === MAX_PATTERN;
    const delay = capped ? Math.max(200, Math.min(REBUILD_S * 1000, coveredMs - 100)) : REBUILD_S * 1000;
    this.timer = setTimeout(() => this._tick(), delay);
  }
}
