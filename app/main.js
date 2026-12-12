import { prepareScore, HapticEngine, intensityAt, activeLayers, LAYERS, STRENGTHS, samplePattern, capPattern } from './haptics.js?v=__V__';
import { TapSync, NUDGE_S } from './sync.js?v=__V__';
import { parseLRC, Lyrics, LiveSpeech } from './captions.js?v=__V__';
import { LiveHaptics } from './live.js?v=__V__';

const $ = (id) => document.getElementById(id);
const PARAMS = new URLSearchParams(location.search);
const DEBUG = PARAMS.has('debug');
// PWM settings: a strength preset (saved), optionally overridden by ?slot=40&minon=15 for fine tuning.
const num = (k) => (PARAMS.has(k) && Number(PARAMS.get(k)) > 0 ? Number(PARAMS.get(k)) : undefined);
const PWM = { ...STRENGTHS.normal };
function applyStrength(name) {
  const preset = STRENGTHS[name] ? name : 'normal';
  Object.assign(PWM, STRENGTHS[preset], {
    ...(num('slot') && { slotMs: num('slot') }),
    ...(num('minon') && { minOnMs: num('minon') }),
  });
  try { localStorage.setItem('strength', preset); } catch { /* private mode */ }
  for (const b of document.querySelectorAll('[data-strength]')) {
    b.setAttribute('aria-checked', String(b.dataset.strength === preset));
  }
}
const LAYER_COLORS = { drop: '--drop', kick: '--kick', snare: '--snare', bass: '--bass', vocals: '--vocals' };

const state = {
  mode: 'song',          // 'song' | 'speech' (live captions only)
  score: null,           // prepared score
  lyrics: new Lyrics(),
  sync: new TapSync(),
  engine: null,
  enabled: new Set(LAYERS),
  wakeLock: null,
  raf: 0,
  shown: 0,              // smoothed pulse intensity
  speechText: '',
};

const speech = new LiveSpeech((text) => {
  state.speechText = text;
  if (state.mode === 'speech' || speech.active) renderCaptions();
});

// ---------- Screens ----------

function show(screen) {
  $('picker').hidden = screen !== 'picker';
  $('player').hidden = screen !== 'player';
  window.scrollTo(0, 0);
}

async function loadSongList() {
  const list = $('song-list');
  try {
    const res = await fetch('songs/index.json', { cache: 'no-cache' });
    const songs = await res.json();
    list.innerHTML = '';
    for (const song of songs) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.className = 'song';
      btn.type = 'button';
      btn.innerHTML = `<span><strong></strong><small></small></span><span class="play" aria-hidden="true">▶</span>`;
      btn.querySelector('strong').textContent = song.title;
      btn.querySelector('small').textContent = song.artist || '';
      btn.addEventListener('click', () => openSong(song.id));
      li.append(btn);
      list.append(li);
    }
  } catch (err) {
    list.innerHTML = '<li class="warning">Could not load songs. Serve the app over HTTP(S), not file://.</li>';
    console.error(err);
  }
}

async function openSong(id) {
  const scoreRes = await fetch(`songs/${id}/score.json`, { cache: 'no-cache' });
  state.score = prepareScore(await scoreRes.json());
  try {
    const lrcRes = await fetch(`songs/${id}/lyrics.lrc`, { cache: 'no-cache' });
    state.lyrics = new Lyrics(lrcRes.ok ? parseLRC(await lrcRes.text()) : []);
  } catch {
    state.lyrics = new Lyrics();
  }
  state.mode = 'song';
  state.engine = new HapticEngine(state.score, () => state.sync.position(), state.enabled, PWM);
  $('song-title').textContent = state.score.title;
  setPlaying(false);
  renderTime(0);
  renderCaptions();
  show('player');
}

// Live mode: no song; vibration follows the room sound from the mic, plus live captions.
const live = new LiveHaptics(PWM);

function openSpeechOnly() {
  state.mode = 'speech';
  state.score = null;
  state.engine = null;
  $('song-title').textContent = 'Live';
  $('song-time').textContent = 'Listening…';
  state.speechText = speech.supported ? 'Waiting for speech…' : 'Live captions need Chrome.';
  setPlaying(false);
  show('player');
  // Still inside the tap: start captions and the mic (and its AudioContext) now.
  toggleSpeech(true);
  startLiveVibration();
  renderCaptions();
  requestWakeLock();
  liveLoop();
}

/** Mic haptics on; once the mic is open, captions switch to that same track (one shared mic). */
function startLiveVibration() {
  setVibeButton(true);
  live.start().then(() => {
    if (live.running) speech.setTrack(live.track);
  }).catch((err) => {
    console.warn('Live haptics unavailable', err);
    setVibeButton(false);
    $('song-time').textContent = 'Mic blocked: no vibration';
    state.speechText = 'Allow the microphone to feel the sound (tap the lock icon in the address bar).';
    lastCaption = '';
    renderCaptions();
  });
}

/** Mic haptics off: frees the microphone so captions can use it on their own. */
function stopLiveVibration() {
  live.stop();
  speech.setTrack(null);
  setVibeButton(false);
}

function setVibeButton(on) {
  const btn = $('live-vibe');
  btn.setAttribute('aria-pressed', String(on));
  btn.textContent = on ? 'Vibration on' : 'Vibration off';
}

function liveLoop() {
  renderPulse(live.intensity, 'kick');
  if (DEBUG) {
    const s = live.stats;
    const f = (x, n = 1) => (x === undefined ? '-' : x.toFixed(n));
    $('debug').textContent = [
      `live mic ${live.running && live.analyser ? 'on' : 'off'}  hits ${s.hits ?? 0}  vibrate:${live.canVibrate}`,
      `dB ${f(s.db)}  floor ${f(s.floor)}  ceil ${f(s.ceil)}  level ${f(s.level, 2)}`,
      `flux ${f(s.flux, 4)}  threshold ${f(s.threshold, 4)}`,
      `pwm slot ${PWM.slotMs} minon ${PWM.minOnMs}`,
      `speech ${speech.active ? speech.lang : 'off'} via ${speech.source || '-'}  results ${speech.results || 0}  err ${speech.lastError || '-'}`,
    ].join('\n');
  }
  state.raf = requestAnimationFrame(liveLoop);
}

/** Toggles the bottom area between the START button and the playing controls. */
function setPlaying(playing) {
  const speechMode = state.mode === 'speech';
  $('ready').hidden = playing || speechMode;
  $('controls').hidden = !playing && !speechMode;
  $('layers').hidden = speechMode;
  document.querySelector('.nudge-row').hidden = speechMode;
  document.querySelector('.controls .hint').hidden = speechMode;
  $('live-vibe').hidden = !speechMode;
  $('start').textContent = 'START';
}

// ---------- Playback ----------

function start() {
  // Runs inside the tap handler: the user gesture unlocks vibration.
  state.sync.start(0);
  state.engine.start();
  setPlaying(true);
  loop();
  requestWakeLock(); // never await: a stalled request must not block playback
}

function stop({ finished = false } = {}) {
  state.engine?.stop();
  live.stop();
  state.sync.stop();
  cancelAnimationFrame(state.raf);
  state.shown = 0;
  renderPulse(0, null);
  renderTime(0);
  renderCaptions();
  $('drop-callout').textContent = '';
  releaseWakeLock();
  setPlaying(false);
  if (finished) $('start').textContent = 'PLAY AGAIN';
}

function leavePlayer() {
  stop();
  toggleSpeech(false);
  state.mode = 'song';
  show('picker');
}

function nudge(seconds) {
  state.sync.nudge(seconds);
  state.engine?.refresh();
}

function resync() {
  state.sync.start(0);
  state.engine?.refresh();
}

function loop() {
  const pos = state.sync.position();
  const { score } = state;
  if (pos > score.duration + 1) {
    stop({ finished: true });
    return;
  }
  const { i, layer } = intensityAt(score, pos, state.enabled);
  // Fast attack, smooth release so short hits stay visible.
  state.shown = Math.max(i, state.shown * 0.82);
  renderPulse(state.shown, layer);
  renderLayerHits(activeLayers(score, pos, state.enabled));
  renderTime(pos);
  renderDrop(pos);
  renderCaptions(pos);
  if (DEBUG) renderDebug(pos);
  state.raf = requestAnimationFrame(loop);
}

// ---------- Rendering ----------

let lastLayer = 'kick';
function renderPulse(i, layer) {
  const el = $('pulse');
  el.style.setProperty('--i', i.toFixed(3));
  if (layer) lastLayer = layer;
  el.style.setProperty('--c', `var(${LAYER_COLORS[lastLayer]})`);
}

function renderLayerHits(active) {
  for (const btn of document.querySelectorAll('.layer')) {
    btn.classList.toggle('hit', active.includes(btn.dataset.layer));
  }
}

const fmt = (s) => {
  s = Math.max(0, s);
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

function renderTime(pos) {
  if (!state.score) return;
  $('song-time').textContent = `${fmt(pos)} / ${fmt(state.score.duration)}`;
}

function renderDrop(pos) {
  const next = (state.score.drops || []).find((d) => pos < d + 1.2 && pos > d - 4);
  let text = '';
  if (next !== undefined) text = pos < next ? `DROP IN ${Math.ceil(next - pos)}` : 'DROP!';
  $('drop-callout').textContent = text;
}

let lastCaption = '';
function renderCaptions(pos = state.sync.position()) {
  let current = '';
  let next = '';
  if (speech.active || state.mode === 'speech') {
    current = state.speechText;
  } else if (state.lyrics.empty) {
    current = state.sync.running ? '♪' : '';
  } else {
    ({ current, next } = state.lyrics.at(pos));
  }
  const key = current + '\n' + next;
  if (key === lastCaption) return; // avoid re-announcing to screen readers every frame
  lastCaption = key;
  $('caption-current').textContent = current;
  $('caption-next').textContent = next;
}

function renderDebug(pos) {
  const e = state.engine;
  const p = e?.lastPattern || [];
  $('debug').textContent = [
    `pos ${pos.toFixed(3)}s  offset ${state.sync.offset.toFixed(2)}s  vibrate:${e?.supported} last:${e?.lastResult}`,
    `active ${activeLayers(state.score, pos, state.enabled).join(',') || '-'}`,
    `enabled ${[...state.enabled].join(',')}`,
    `window @${e?.lastBuiltAt.toFixed(2)}s  ${p.length} segs  pwm slot ${PWM.slotMs} minon ${PWM.minOnMs}`,
    `pattern [${p.slice(0, 24).join(',')}${p.length > 24 ? ',…' : ''}]`,
  ].join('\n');
}

// ---------- Live speech ----------

function toggleSpeech(on = !speech.active) {
  if (on) speech.start(live.track);
  else speech.stop();
  $('speech-toggle').setAttribute('aria-pressed', String(speech.active));
  if (!speech.active) state.speechText = '';
  lastCaption = '';
  renderCaptions();
}

// Caption language (Web Speech). Romanian by default; remembered between visits.
const LANGS = [
  { code: 'ro-RO', label: 'RO' },
  { code: 'en-US', label: 'EN' },
];

function setLang(code) {
  const lang = LANGS.find((l) => l.code === code) || LANGS[0];
  speech.setLang(lang.code);
  try { localStorage.setItem('captionLang', lang.code); } catch { /* private mode */ }
  for (const btn of document.querySelectorAll('.lang-btn')) {
    btn.textContent = lang.label;
    btn.setAttribute('aria-label', `Caption language: ${lang.label}. Tap to change.`);
  }
}

function cycleLang() {
  const k = LANGS.findIndex((l) => l.code === speech.lang);
  setLang(LANGS[(k + 1) % LANGS.length].code);
}

// ---------- Vibration test ----------

function testVibration() {
  const el = $('vibrate-status');
  el.hidden = false;
  if (!('vibrate' in navigator)) {
    el.className = 'vibrate-status bad';
    el.textContent = "This browser has no vibration support. Use Chrome on Android.";
    return;
  }
  // One long buzz (proves the phone can vibrate), then 2 s of song-like beats at the chosen strength.
  const ok = navigator.vibrate(capPattern([400, 400, ...samplePattern(PWM)])[0]);
  el.className = ok ? 'vibrate-status' : 'vibrate-status bad';
  el.textContent = ok
    ? 'One long buzz, then 2 seconds of beats. Beats too weak or missing? Pick Strong and test again. Nothing at all? Turn off Silent mode and check Android vibration settings.'
    : 'Chrome blocked the vibration. Reload the page and tap again.';
}

// ---------- Wake lock ----------

async function requestWakeLock() {
  try {
    state.wakeLock = await navigator.wakeLock?.request('screen');
  } catch (err) {
    console.warn('Wake lock unavailable', err);
  }
}

function releaseWakeLock() {
  state.wakeLock?.release().catch(() => {});
  state.wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !(state.sync.running || live.running)) return;
  // The lock is dropped when the page is hidden, and timers were throttled: catch up.
  requestWakeLock();
  state.engine?.refresh();
});

// ---------- Wiring ----------

$('start').addEventListener('click', start);
$('stop').addEventListener('click', () => (state.mode === 'speech' ? leavePlayer() : stop()));
$('back').addEventListener('click', leavePlayer);
$('nudge-minus').addEventListener('click', () => nudge(-NUDGE_S));
$('nudge-plus').addEventListener('click', () => nudge(NUDGE_S));
$('resync').addEventListener('click', resync);
$('speech-toggle').addEventListener('click', () => toggleSpeech());
$('live-vibe').addEventListener('click', () => (live.running ? stopLiveVibration() : startLiveVibration()));
$('speech-only').addEventListener('click', openSpeechOnly);
$('vibrate-test').addEventListener('click', testVibration);
for (const btn of document.querySelectorAll('.lang-btn')) btn.addEventListener('click', cycleLang);
for (const btn of document.querySelectorAll('[data-strength]')) {
  btn.addEventListener('click', () => applyStrength(btn.dataset.strength));
}

for (const btn of document.querySelectorAll('.layer')) {
  btn.addEventListener('click', () => {
    const name = btn.dataset.layer;
    if (state.enabled.has(name)) state.enabled.delete(name);
    else state.enabled.add(name);
    btn.setAttribute('aria-pressed', String(state.enabled.has(name)));
    state.engine?.refresh();
  });
}

if (!('vibrate' in navigator)) $('vibrate-warning').hidden = false;
if (!speech.supported) {
  $('speech-toggle').hidden = true;
  for (const btn of document.querySelectorAll('.lang-btn')) btn.hidden = true;
}
let savedLang = null;
try { savedLang = localStorage.getItem('captionLang'); } catch { /* private mode */ }
setLang(savedLang || 'ro-RO');
let savedStrength = null;
try { savedStrength = localStorage.getItem('strength'); } catch { /* private mode */ }
applyStrength(savedStrength || 'normal');
if (DEBUG) $('debug').hidden = false;

// Build id, stamped by the deploy workflow (shows 'dev' locally).
const BUILD = '__V__';
$('build').textContent = `build ${BUILD.startsWith('__') ? 'dev' : BUILD}`;

// Network-first service worker: always the latest deploy when online, last copy when offline.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('SW registration failed', err));
}

loadSongList();
