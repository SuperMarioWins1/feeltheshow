// Play the song on the phone itself, with vibrations locked to the audio clock (perfect demo sync).
// Copyrighted audio is never hosted: the user picks the file from their own phone once and it is kept
// on that phone (IndexedDB). Songs marked "audio": "synth" get a beat synthesised from their score.

const DB = 'feeltheshow-audio';
const STORE = 'files';

function db() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Audio file the user picked earlier for this song, or null. */
export async function loadSavedAudio(songId) {
  try {
    const d = await db();
    return await new Promise((resolve) => {
      const req = d.transaction(STORE).objectStore(STORE).get(songId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveAudio(songId, blob) {
  try {
    const d = await db();
    await new Promise((resolve) => {
      const tx = d.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(blob, songId);
      tx.oncomplete = tx.onerror = () => resolve();
    });
  } catch { /* storage unavailable: the file just isn't remembered */ }
}

/** Render a simple beat from a score's layers (for synthetic test songs: no audio file exists). */
export async function synthBeat(score) {
  const sr = 44100;
  const ctx = new OfflineAudioContext(1, Math.ceil((score.duration + 1) * sr), sr);
  const noise = ctx.createBuffer(1, sr / 5, sr);
  const nd = noise.getChannelData(0);
  for (let k = 0; k < nd.length; k++) nd[k] = Math.random() * 2 - 1;

  const tone = (t, f0, f1, dur, gain, type = 'sine') => {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + dur);
  };
  const L = score.layers;
  for (const e of L.kick || []) tone(e.t, 120, 45, 0.18, 0.9 * e.i);
  for (const e of L.snare || []) {
    const s = ctx.createBufferSource();
    const g = ctx.createGain();
    const f = ctx.createBiquadFilter();
    s.buffer = noise;
    f.type = 'highpass';
    f.frequency.value = 1200;
    g.gain.setValueAtTime(0.5 * e.i, e.t);
    g.gain.exponentialRampToValueAtTime(0.001, e.t + 0.12);
    s.connect(f).connect(g).connect(ctx.destination);
    s.start(e.t);
    tone(e.t, 220, 180, 0.08, 0.25 * e.i, 'triangle');
  }
  for (const e of L.bass || []) tone(e.t, 55, 55, e.ms / 1000 + 0.05, 0.25 * e.i, 'sawtooth');
  return ctx.startRendering();
}

/**
 * Song-position clock driven by audio playback. Same interface as TapSync, so the haptic engine,
 * captions and controls work unchanged. Position subtracts the output latency, so vibrations meet
 * the sound as it leaves the speaker, not as it is scheduled.
 */
export class AudioClock {
  constructor(ctx, buffer) {
    this.ctx = ctx;
    this.buffer = buffer;
    this.offset = 0;
    this.src = null;
    this.startAt = null;
  }

  get running() {
    return this.src !== null;
  }

  get latency() {
    return (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0);
  }

  /** Play from `at` seconds (Restart calls start(0)). */
  start(at = 0) {
    this._stopSource();
    this.offset = 0;
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.connect(this.ctx.destination);
    this.startAt = this.ctx.currentTime + 0.05 - at; // tiny lead so the first sample isn't clipped
    src.start(this.ctx.currentTime + 0.05, Math.max(0, at));
    this.src = src;
  }

  position() {
    if (this.startAt === null) return 0;
    return this.ctx.currentTime - this.startAt - this.latency + this.offset;
  }

  /** Shifts the vibrations relative to the audio (the audio itself keeps playing). */
  nudge(seconds) {
    this.offset += seconds;
  }

  stop() {
    this._stopSource();
    this.startAt = null;
    this.offset = 0;
  }

  _stopSource() {
    if (this.src) {
      try { this.src.stop(); } catch { /* already stopped */ }
      this.src.disconnect();
    }
    this.src = null;
  }
}
