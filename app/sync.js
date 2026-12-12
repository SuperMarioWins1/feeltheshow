// Song-position clocks.
// 1. TapSync (must-have): user taps Start when the song starts; position = elapsed time + nudge offset.
// 2. Mic sync (stretch): not built yet. It will expose the same position()/nudge() interface.

export const NUDGE_S = 0.1;

export class TapSync {
  constructor() {
    this.t0 = null;
    this.offset = 0;
  }

  /** Song starts now. Also used to re-sync mid-song (tap on the song's first beat). */
  start(at = 0) {
    this.t0 = performance.now();
    this.offset = at;
  }

  get running() {
    return this.t0 !== null;
  }

  /** Current song position in seconds. */
  position() {
    if (this.t0 === null) return 0;
    return (performance.now() - this.t0) / 1000 + this.offset;
  }

  /** Positive = jump ahead (use when vibrations feel late). */
  nudge(seconds) {
    this.offset += seconds;
  }

  stop() {
    this.t0 = null;
    this.offset = 0;
  }
}

/**
 * "Tap the beat" calibration: the user taps along with the kick a few times; each tap is compared
 * with the nearest kick in the score. Returns the correction (seconds to add to the song position)
 * once enough taps agree, or null. Removes the reaction delay of the Start tap.
 *
 * @param {number[]} taps   song positions (s) at each tap
 * @param {number[]} kicks  sorted kick times (s) from score.json
 * @param {number} beat     beat period (s)
 */
export function beatCorrection(taps, kicks, beat, { minTaps = 4, maxSpread = 0.08 } = {}) {
  const offsets = [];
  for (const tap of taps) {
    // Nearest kick within half a beat (a tap can only be matched to one beat).
    let best = null;
    for (const k of kicks) {
      if (Math.abs(k - tap) <= beat / 2 && (best === null || Math.abs(k - tap) < Math.abs(best - tap))) best = k;
      if (k > tap + beat) break;
    }
    if (best !== null) offsets.push(best - tap);
  }
  if (offsets.length < minTaps) return null;
  const recent = offsets.slice(-minTaps).sort((a, b) => a - b);
  const spread = recent[recent.length - 1] - recent[0];
  if (spread > maxSpread) return null; // taps disagree: keep tapping
  return recent[Math.floor(recent.length / 2)];
}
