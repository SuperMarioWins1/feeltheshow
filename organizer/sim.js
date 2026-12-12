// Haptic simulator: plays a score (or a set list of them) the way a fan's phone would.
// - Lanes: an 8 s window of the layers scrolling past the playhead; overview: the whole song (click to seek).
// - Pulse: the intensity the phone plays right now (same priority/ducking as the app: haptics.js).
// - Hear it: each event as a click/thump through the speakers, for laptops that can't vibrate.
// - Feel it: on Android, the real vibration engine of the app.
// - Track: when the organizer dropped an audio file this session, it plays along (local only).

import { prepareScore, intensityAt, HapticEngine, STRENGTHS, LAYERS } from '../app/haptics.js?v=__V__';

const LANES = ['drop', ...LAYERS];
const WINDOW_BEFORE = 2, WINDOW_AFTER = 6;
const LOOKAHEAD = 0.25;

function css(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export class Simulator {
  /** @param {{lanes:HTMLCanvasElement, overview:HTMLCanvasElement, onChange:Function}} opts */
  constructor({ lanes, overview, onChange }) {
    this.lanes = lanes;
    this.overview = overview;
    this.onChange = onChange || (() => {});
    this.enabled = new Set(['kick', 'snare']);
    this.strength = 'normal';
    this.sound = true;
    this.vibrate = 'vibrate' in navigator;
    this.useTrack = true;
    this.queue = [];      // [{id, title, artist, raw, audioUrl?}]
    this.index = -1;
    this.song = null;
    this.prepared = null;
    this.playing = false;
    this.pos = 0;
    this.t0 = 0;
    this.audioEl = new Audio();
    this.audioEl.preload = 'auto';
    this.ctx = null;
    this.scheduledUntil = 0;
    this.voices = new Set();
    this.engine = null;
    overview.addEventListener('click', (e) => {
      if (!this.prepared) return;
      const r = overview.getBoundingClientRect();
      this.seek(((e.clientX - r.left) / r.width) * this.prepared.duration);
    });
    new ResizeObserver(() => this.draw()).observe(lanes);
    this.raf = requestAnimationFrame(() => this._frame());
  }

  /** Load a list of songs and select one (no autoplay). */
  load(queue, index = 0) {
    this.pause();
    this.queue = queue;
    this._select(index);
  }

  _select(index) {
    this.index = index;
    this.song = this.queue[index] || null;
    this.prepared = this.song ? prepareScore(this.song.raw) : null;
    this.pos = 0;
    this.audioEl.removeAttribute('src');
    if (this.song?.audioUrl) this.audioEl.src = this.song.audioUrl;
    this.engine = this.prepared ? new HapticEngine(this.prepared, () => this.position(), this.enabled, STRENGTHS[this.strength]) : null;
    this.onChange();
    this.draw();
  }

  /** The score changed (e.g. drops edited): keep the position. */
  refreshScore(raw) {
    if (!this.song) return;
    this.song.raw = raw;
    const pos = this.position();
    this.prepared = prepareScore(raw);
    this.engine?.stop();
    this.engine = new HapticEngine(this.prepared, () => this.position(), this.enabled, STRENGTHS[this.strength]);
    if (this.playing) { this.seek(pos); }
    this.draw();
  }

  get hasTrack() {
    return !!this.song?.audioUrl;
  }

  get trackOn() {
    return this.hasTrack && this.useTrack;
  }

  position() {
    if (!this.playing) return this.pos;
    if (this.trackOn) return this.audioEl.currentTime;
    return this.pos + (performance.now() - this.t0) / 1000;
  }

  async play() {
    if (!this.prepared || this.playing) return;
    if (this.pos >= this.prepared.duration) this.pos = 0;
    if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (this.ctx.state === 'suspended') this.ctx.resume();
    this.playing = true;
    this.t0 = performance.now();
    if (this.trackOn) {
      this.audioEl.currentTime = this.pos;
      this.audioEl.play().catch(() => {});
    }
    this.scheduledUntil = this.pos;
    if (this.vibrate && this.engine) { this.engine.pwm = STRENGTHS[this.strength]; this.engine.start(); }
    this.onChange();
  }

  pause() {
    if (!this.playing) return;
    this.pos = this.position();
    this.playing = false;
    this.audioEl.pause();
    this.engine?.stop();
    this._silence();
    this.onChange();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  seek(t) {
    if (!this.prepared) return;
    t = Math.max(0, Math.min(this.prepared.duration, t));
    this.pos = t;
    this.t0 = performance.now();
    if (this.trackOn) this.audioEl.currentTime = t;
    this._silence();
    this.scheduledUntil = t;
    if (this.playing) this.engine?.refresh();
    this.draw();
  }

  next() {
    if (this.index < this.queue.length - 1) {
      const was = this.playing;
      this.pause();
      this._select(this.index + 1);
      if (was) this.play();
      return true;
    }
    return false;
  }

  prev() {
    if (this.position() > 3 || this.index === 0) return this.seek(0);
    const was = this.playing;
    this.pause();
    this._select(this.index - 1);
    if (was) this.play();
  }

  setLayer(name, on) {
    if (on) this.enabled.add(name); else this.enabled.delete(name);
    this.engine?.refresh();
    this._silence();
    this.scheduledUntil = this.position();
    this.draw();
  }

  setStrength(name) {
    this.strength = name;
    if (this.engine) { this.engine.pwm = STRENGTHS[name]; this.engine.refresh(); }
  }

  setVibrate(on) {
    this.vibrate = on;
    if (!this.playing || !this.engine) return;
    if (on) this.engine.start(); else this.engine.stop();
  }

  setTrack(on) {
    const pos = this.position();
    this.useTrack = on;
    if (this.playing) {
      this.pos = pos;
      this.t0 = performance.now();
      if (this.trackOn) { this.audioEl.currentTime = pos; this.audioEl.play().catch(() => {}); } else this.audioEl.pause();
    }
  }

  // ---------- sound: one short synth voice per haptic event ----------

  _silence() {
    for (const v of this.voices) { try { v.stop(); } catch { /* already done */ } }
    this.voices.clear();
  }

  _schedule(pos) {
    if (!this.sound || !this.ctx) { this.scheduledUntil = pos + LOOKAHEAD; return; }
    const from = Math.max(this.scheduledUntil, pos), to = pos + LOOKAHEAD;
    if (to <= from) return;
    const base = this.ctx.currentTime - pos;
    for (const name of LANES) {
      if (name !== 'drop' && !this.enabled.has(name)) continue;
      for (const e of this.prepared.layers[name]) {
        if (e.t < from) continue;
        if (e.t >= to) break;
        this._voice(name, e, base + e.t);
      }
    }
    this.scheduledUntil = to;
  }

  _voice(layer, e, when) {
    const ctx = this.ctx;
    const out = ctx.createGain();
    out.connect(ctx.destination);
    const dur = Math.max(0.04, e.ms / 1000);
    const env = (peak, len) => {
      out.gain.setValueAtTime(0.0001, when);
      out.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), when + 0.004);
      out.gain.exponentialRampToValueAtTime(0.0001, when + len);
    };
    const osc = (type, f0, f1, len) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.setValueAtTime(f0, when);
      if (f1) o.frequency.exponentialRampToValueAtTime(f1, when + len);
      o.connect(out);
      o.start(when);
      o.stop(when + len + 0.02);
      this.voices.add(o);
      o.onended = () => { this.voices.delete(o); out.disconnect(); };
    };
    const noise = (len, filterType, f) => {
      const buf = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * len), ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let k = 0; k < d.length; k++) d[k] = Math.random() * 2 - 1;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const flt = ctx.createBiquadFilter();
      flt.type = filterType;
      flt.frequency.value = f;
      src.connect(flt).connect(out);
      src.start(when);
      this.voices.add(src);
      src.onended = () => { this.voices.delete(src); out.disconnect(); };
    };
    const i = Math.min(1, e.i);
    if (layer === 'kick') { env(0.9 * i, 0.16); osc('sine', 120, 42, 0.16); }
    else if (layer === 'snare') { env(0.45 * i, 0.12); noise(0.12, 'bandpass', 1900); }
    else if (layer === 'bass') { env(0.35 * i, dur + 0.05); osc('sine', 72, 0, dur + 0.05); }
    else if (layer === 'vocals') { env(0.12 * i, dur); osc('triangle', 660, 0, dur); }
    else if (e.ms >= 400) { env(0.8, 0.9); osc('sine', 55, 30, 0.9); noise(0.9, 'lowpass', 300); } // the drop
    else { env(0.4 * i, 0.06); osc('sine', 90, 60, 0.06); } // build-up ticks
  }

  // ---------- drawing ----------

  _frame() {
    if (this.playing && this.prepared) {
      const pos = this.position();
      if (pos >= this.prepared.duration + 0.3) {
        if (!this.next()) { this.pause(); this.pos = this.prepared.duration; this.onChange(); }
      } else {
        this._schedule(pos);
      }
    }
    this.draw();
    this.raf = requestAnimationFrame(() => this._frame());
  }

  /** {i, layer} the phone plays now. */
  now() {
    if (!this.prepared) return { i: 0, layer: null };
    return intensityAt(this.prepared, this.position(), this.enabled);
  }

  _ctx2d(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    return [g, w, h];
  }

  draw() {
    const colors = Object.fromEntries(LANES.map((n) => [n, css(`--${n}`) || '#30fd28']));
    const hair = css('--hair') || 'rgba(255,255,255,.13)';
    const muted = css('--muted') || '#7f847e';
    const text = css('--text') || '#e9ece8';
    const accent = css('--accent') || '#30fd28';

    // Lanes: [pos - 2 s, pos + 6 s]
    {
      const [g, w, h] = this._ctx2d(this.lanes);
      const labelW = 64;
      const laneH = (h - 18) / LANES.length;
      const pos = this.position();
      const t0 = pos - WINDOW_BEFORE, t1 = pos + WINDOW_AFTER;
      const x = (t) => labelW + ((t - t0) / (t1 - t0)) * (w - labelW);
      g.font = '600 10px Montserrat, system-ui, sans-serif';
      g.textBaseline = 'middle';
      // beat grid from the first kick
      if (this.prepared?.bpm) {
        const period = 60 / this.prepared.bpm;
        const first = this.prepared.layers.kick[0]?.t ?? 0;
        g.strokeStyle = hair;
        g.lineWidth = 1;
        for (let t = first + Math.ceil((t0 - first) / period) * period; t < t1; t += period) {
          g.beginPath(); g.moveTo(x(t), 0); g.lineTo(x(t), h - 18); g.stroke();
        }
      }
      LANES.forEach((name, k) => {
        const y0 = k * laneH;
        const on = name === 'drop' || this.enabled.has(name);
        g.fillStyle = on ? text : muted;
        g.fillText(name.toUpperCase(), 0, y0 + laneH / 2);
        g.strokeStyle = hair;
        g.beginPath(); g.moveTo(labelW, y0 + laneH); g.lineTo(w, y0 + laneH); g.stroke();
        if (!this.prepared) return;
        g.globalAlpha = on ? 1 : 0.25;
        g.fillStyle = colors[name];
        for (const e of this.prepared.layers[name]) {
          const end = e.t + e.ms / 1000;
          if (end < t0) continue;
          if (e.t > t1) break;
          const bh = Math.max(3, (laneH - 8) * Math.min(1, e.i));
          g.fillRect(x(e.t), y0 + (laneH - bh) / 2, Math.max(2, x(end) - x(e.t)), bh);
        }
        g.globalAlpha = 1;
      });
      // time labels
      g.fillStyle = muted;
      g.textBaseline = 'alphabetic';
      for (let t = Math.ceil(Math.max(0, t0)); t < t1; t++) g.fillText(fmt(t), x(t) - 10, h - 4);
      // playhead
      g.strokeStyle = accent;
      g.lineWidth = 2;
      g.beginPath(); g.moveTo(x(pos), 0); g.lineTo(x(pos), h - 18); g.stroke();
    }

    // Overview: the whole song
    {
      const [g, w, h] = this._ctx2d(this.overview);
      if (!this.prepared) return;
      const d = this.prepared.duration || 1;
      const x = (t) => (t / d) * w;
      const rowH = h / LANES.length;
      LANES.forEach((name, k) => {
        const on = name === 'drop' || this.enabled.has(name);
        g.globalAlpha = on ? 0.9 : 0.2;
        g.fillStyle = colors[name];
        for (const e of this.prepared.layers[name]) g.fillRect(x(e.t), k * rowH + 1, Math.max(1, x(e.ms / 1000)), rowH - 2);
      });
      g.globalAlpha = 1;
      g.fillStyle = text;
      for (const t of this.prepared.drops || []) g.fillRect(x(t) - 1, 0, 2, h);
      g.fillStyle = accent;
      g.fillRect(x(this.position()) - 1, 0, 2, h);
    }
  }
}

export function fmt(t) {
  t = Math.max(0, Math.floor(t));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}
