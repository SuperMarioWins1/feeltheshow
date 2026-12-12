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
