// Captions: synced lyrics from .lrc files + live speech (Chrome Web Speech API) between songs.

/** Parse LRC text into [{t, text}] sorted by time. Supports several timestamps per line. */
export function parseLRC(text) {
  const lines = [];
  const stamp = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
  for (const raw of text.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(stamp)];
    if (!stamps.length) continue; // metadata tags like [ar:...] don't match the time pattern
    const words = raw.replace(stamp, '').trim();
    for (const m of stamps) lines.push({ t: Number(m[1]) * 60 + Number(m[2]), text: words });
  }
  return lines.sort((a, b) => a.t - b.t);
}

export class Lyrics {
  constructor(lines = []) {
    this.lines = lines;
  }

  get empty() {
    return this.lines.length === 0;
  }

  /** {current, next} lyric text at song time t. Empty lines in the LRC clear the caption. */
  at(t) {
    let idx = -1;
    for (let k = 0; k < this.lines.length && this.lines[k].t <= t; k++) idx = k;
    return {
      current: idx >= 0 ? this.lines[idx].text : '',
      next: this.lines[idx + 1]?.text || '',
    };
  }
}

/** Continuous live captions via webkitSpeechRecognition (Chrome only). */
export class LiveSpeech {
  constructor(onText, lang = 'ro-RO') {
    const SR = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);
    this.supported = Boolean(SR);
    this.active = false;
    this.onText = onText;
    if (!SR) return;
    this.rec = new SR();
    this.rec.lang = lang;
    this.rec.continuous = true;
    this.rec.interimResults = true;
    this.rec.onresult = (ev) => {
      let finalText = '';
      let interim = '';
      for (let k = ev.resultIndex; k < ev.results.length; k++) {
        const r = ev.results[k];
        if (r.isFinal) finalText += r[0].transcript;
        else interim += r[0].transcript;
      }
      this.results = (this.results || 0) + 1;
      this.lastResultAt = performance.now();
      this.lastError = '';
      this.onText((finalText || interim).trim(), !interim);
    };
    // Chrome ends sessions after silence; keep it alive while the user wants captions.
    // Short delay so a recogniser that fails instantly can't spin in a tight restart loop.
    this.rec.onend = () => {
      if (!this.active) return;
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        if (this.active) this._begin();
      }, 300);
    };
    this.rec.onerror = (ev) => {
      this.lastError = ev.error;
      // 'no-speech' and 'aborted' are routine (silence, restarts): the session just restarts.
      const msg = {
        'not-allowed': 'Microphone permission denied',
        'service-not-allowed': 'Microphone permission denied',
        'audio-capture': 'Captions can’t reach the microphone. Turn vibration off to free it.',
        network: 'Captions need an internet connection',
        'language-not-supported': 'This language isn’t available for captions on this phone',
      }[ev.error];
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') this.active = false;
      if (msg) this.onText(msg, true);
    };
  }

  get lang() {
    return this.rec?.lang;
  }

  /** Switch recognition language; restarts a running session (onend restarts it with the new lang). */
  setLang(lang) {
    if (!this.supported || this.rec.lang === lang) return;
    this.rec.lang = lang;
    if (this.active) this.rec.stop();
  }

  /**
   * @param {MediaStreamTrack} [track]  mic track already open in the page (live haptics).
   *   Recent Chrome can recognise from it, so captions and haptics share one microphone instead of
   *   fighting over it (Android gives the mic to one recorder only). Older Chrome ignores it.
   */
  start(track) {
    if (!this.supported || this.active) return;
    this.active = true;
    this.track = track;
    this._begin();
  }

  /** Switch the audio source of a running session (null = Chrome opens its own mic). */
  setTrack(track) {
    this.track = track;
    if (this.active) this.rec.abort(); // onend restarts with the new source
  }

  _begin() {
    const track = this.track?.readyState === 'live' ? this.track : null;
    try {
      if (track) this.rec.start(track);
      else this.rec.start();
      this.source = track ? 'shared mic' : 'own mic';
    } catch (err) {
      if (err.name === 'InvalidStateError') return; // already running
      // Chrome without track support may reject the argument: fall back to its own mic.
      try { this.rec.start(); this.source = 'own mic'; } catch { /* already started */ }
    }
  }

  stop() {
    this.active = false;
    clearTimeout(this.restartTimer);
    if (this.supported) this.rec.stop();
  }
}
