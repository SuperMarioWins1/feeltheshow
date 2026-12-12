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
      this.onText((finalText || interim).trim(), !interim);
    };
    // Chrome ends sessions after silence; keep it alive while the user wants captions.
    // Short delay so a recogniser that fails instantly can't spin in a tight restart loop.
    this.rec.onend = () => {
      if (!this.active) return;
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        if (!this.active) return;
        try { this.rec.start(); } catch { /* already started */ }
      }, 300);
    };
    this.rec.onerror = (ev) => {
      this.lastError = ev.error;
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
        this.active = false;
        this.onText('Microphone permission denied', true);
      } else if (ev.error === 'audio-capture') {
        // Usually another mic user (e.g. live haptics) holds the microphone.
        this.onText('Captions can’t reach the microphone right now', true);
      }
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

  start() {
    if (!this.supported || this.active) return;
    this.active = true;
    try { this.rec.start(); } catch { /* already started */ }
  }

  stop() {
    this.active = false;
    clearTimeout(this.restartTimer);
    if (this.supported) this.rec.stop();
  }
}
