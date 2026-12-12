import { prepareScore, HapticEngine, intensityAt, activeLayers, LAYERS, STRENGTHS, samplePattern, sampleLayers, capPattern } from './haptics.js?v=__V__';
import { isIOSApp, isNativeApp, nativeHaptics } from './native.js?v=__V__';
import { loadLineup, nowPlaying, hhmm, localScore, clearCustomLineup } from './lineup.js?v=__V__';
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
  enabled: new Set(['kick', 'snare', 'bass', 'vocals']),   // all layers on by default; kick/snare duck bass/vocals so the beat stays clear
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

// Screens: 'stages' (landing) → player; 'picker' (Demo: every song + Live mode) → player.
function show(screen) {
  for (const id of ['stages', 'picker', 'player']) $(id).hidden = screen !== id;
  window.scrollTo(0, 0);
}

// ---------- Home ----------

// Generated cover art, one per song, like modern album art: a fluid mesh gradient of three colours
// and fine grain. Palette and mesh layout are picked from the song's
// position and title, so consecutive songs never share a palette and a cover never changes.
const PALETTES = [
  ['#3d9bff', '#7b5cff', '#00d4ff'],
  ['#6a5cff', '#e05cff', '#3d9bff'],
  ['#00e0c6', '#3d9bff', '#1b3cff'],
  ['#9b6bff', '#3d9bff', '#ff8ad8'],
  ['#5ac8ff', '#2f5bff', '#c9e6ff'],
  ['#2b6bff', '#00b3ff', '#8a4dff'],
];
function hashOf(text) { let h = 0; for (const c of text) h = (h * 31 + c.codePointAt(0)) >>> 0; return h; }
/** @param {number} [n] position in the song list: consecutive songs never share a palette */
function coverHTML(label, seed, n = hashOf(seed)) {
  let r = hashOf(seed) || 1;
  const rnd = () => ((r = (r * 1664525 + 1013904223) >>> 0) / 2 ** 32);  // small seeded PRNG
  const [c1, c2, c3] = PALETTES[n % PALETTES.length];
  const el = document.createElement('span');
  el.className = 'cover';
  const pct = (a, b) => `${Math.round(a + rnd() * (b - a))}%`;
  const v = {
    '--c1': c1, '--c2': c2, '--c3': c3,
    '--x1': pct(0, 40), '--y1': pct(0, 40), '--x2': pct(60, 100), '--y2': pct(10, 50), '--x3': pct(20, 80), '--y3': pct(70, 100),
    '--rot': `${Math.round(rnd() * 360)}deg`,
  };
  for (const [k, val] of Object.entries(v)) el.style.setProperty(k, val);
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = '<b></b>';
  el.querySelector('b').textContent = label;
  return el;
}

/** Home rows: cover, small label, title, an optional line under it, a play button. The whole row is the button. */
function homeRow(list, cover, top, title, sub, label, onTap) {
  const li = document.createElement('li');
  const btn = document.createElement('button');
  btn.className = 'row'; btn.type = 'button';
  btn.append(cover);
  const txt = document.createElement('span');
  txt.className = 'row-text';
  txt.innerHTML = '<em></em><strong></strong>';
  txt.querySelector('em').textContent = top;
  txt.querySelector('strong').textContent = title;
  if (sub) { const sm = document.createElement('small'); sm.textContent = sub; txt.append(sm); }
  btn.append(txt);
  btn.insertAdjacentHTML('beforeend', '<span class="row-play" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M5 3.2v9.6L13 8z" fill="currentColor"/></svg></span>');
  btn.setAttribute('aria-label', label);
  btn.addEventListener('click', onTap);
  li.append(btn); list.append(li);
}

/**
 * Home: one list, every song once. What's playing on each stage, from the lineup (lineup.js: organizer
 * portal or app/stages.json): a tap starts right away, mid-song if a concert is live, and carries on
 * through its set list. Then the songs not on a stage, then Live mode for anything else.
 */
async function loadStages(songs) {
  state.songs = songs;
  try {
    const { lineup, custom } = await loadLineup(songs);
    state.lineup = lineup;
    $('lineup-note').hidden = !custom;
  } catch (err) {
    state.lineup = null;
    console.error(err);
  }
  renderStages();
}

function renderStages() {
  const live = $('stage-list'), more = $('more-list');
  live.innerHTML = ''; more.innerHTML = '';
  const onStage = new Set();
  let rows = [];
  try { rows = state.lineup ? nowPlaying(state.lineup) : []; } catch (err) { console.error(err); }
  const coverN = (song) => Math.max(0, (state.songs || []).findIndex((x) => x.id === song.id));
  for (const row of rows) {
    const { song } = row;
    onStage.add(song.id);
    const when = {
      live: `Live now · ${row.position}`,
      next: row.starts ? `Starts ${hhmm(row.starts)}` : 'Up next',
      ended: 'Ended · replay',
      open: '',
    }[row.status];
    const artist = row.artist || song.artist;
    homeRow(live, coverHTML(song.title, song.title, coverN(song)), row.stage, song.title, [artist, when].filter(Boolean).join(' · '),
      `${row.stage}: ${song.title} by ${artist}${when ? `, ${when}` : ''}. Opens and starts vibrating.`, () => openStage(row));
  }
  $('live-shelf').hidden = !rows.length;
  for (const song of state.songs || []) {
    if (onStage.has(song.id)) continue;
    homeRow(more, coverHTML(song.title, song.title, coverN(song)), 'Song', song.title, song.artist, `${song.title} by ${song.artist}`,
      () => { state.from = 'stages'; state.queue = []; openSong(song.id, song); });
  }
  // Songs not on a stage get their own shelf; Live mode (any other song) is its own card below.
  $('more-title').hidden = more.hidden = !more.children.length;
}

/** Opening a stage skips the START button: this tap already unlocks vibration. */
async function openStage(row) {
  state.from = 'stages';
  state.queue = [...row.queue];
  await openSong(row.song.id, row.song);
  start(row.status === 'live' ? row.offset : 0);
}

async function loadSongList() {
  const list = $('song-list');
  try {
    const res = await fetch('songs/index.json', { cache: 'no-cache' });
    const songs = await res.json();
    loadStages(songs);
    list.innerHTML = '';
    for (const song of songs) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.className = 'song';
      btn.type = 'button';
      btn.innerHTML = `<span><strong></strong><small></small></span><span class="play" aria-hidden="true">▶</span>`;
      btn.querySelector('strong').textContent = song.title;
      btn.querySelector('small').textContent = [song.artist, song.bpm && `${song.bpm} BPM`].filter(Boolean).join(' · ');
      btn.addEventListener('click', () => { state.from = 'picker'; state.queue = []; openSong(song.id, song); });
      li.append(btn);
      list.append(li);
    }
  } catch (err) {
    list.innerHTML = '<li class="warning">Could not load songs. Serve the app over HTTP(S), not file://.</li>';
    console.error(err);
  }
}

async function openSong(id, entry = { id }) {
  state.entry = entry;
  // "gen-…": made with the organizer portal's haptic generator, saved in this browser. No lyrics.
  const own = id.startsWith('gen-') ? localScore(id) : null;
  const raw = own || await (await fetch(`songs/${id}/score.json`, { cache: 'no-cache' })).json();
  state.score = prepareScore(raw);
  try {
    const lrcRes = own ? null : await fetch(`songs/${id}/lyrics.lrc`, { cache: 'no-cache' });
    state.lyrics = new Lyrics(lrcRes?.ok ? parseLRC(await lrcRes.text()) : []);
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
// ?lead=70 overrides how many ms early locked beats fire (on-site fine tuning for a given phone).
if (num('lead')) live.leadOverride = num('lead') / 1000;

function openSpeechOnly() {
  state.from = 'picker'; // Live mode lives in the Demo screen
  state.mode = 'speech';
  state.score = null;
  state.engine = null;
  $('song-title').textContent = 'Live';
  state.speechText = speech.supported ? '' : 'Live captions need Chrome.';
  setPlaying(false);
  show('player');
  // Still inside the tap: this first live.start() creates the AudioContext that later
  // automatic switches reuse (Android may block creating one without a tap).
  setLiveMode(savedLiveMode(), { fromTap: true });
  requestWakeLock();
  liveLoop();
}

// ---------- Live mode: one microphone, two users ----------
// Android gives the mic to one recorder at a time, so vibration (our mic analysis) and Google
// captions take turns. 'auto': vibrate with the music; when the voice detector hears speech, hand
// the mic to captions (double-tap cue); after ~4 s without new words, take it back.

const CAPTION_IDLE_MS = 4000;    // no new words for this long → back to vibration
const CAPTION_MAX_MS = 10000;    // re-check for music at least this often (captions can't hear the beat;
                                 // sung lyrics keep them busy). Each re-check costs ~3–4 s of captions.
const live_ = { mode: 'vibrate', state: null, since: 0 };

function savedLiveMode() {
  try { return localStorage.getItem('fts-live-mode') || 'vibrate'; } catch { return 'vibrate'; }
}

function setLiveMode(mode, { fromTap = false } = {}) {
  live_.mode = ['auto', 'vibrate', 'captions'].includes(mode) ? mode : 'vibrate';
  try { localStorage.setItem('fts-live-mode', live_.mode); } catch { /* private mode */ }
  for (const b of document.querySelectorAll('[data-live-mode]')) {
    b.setAttribute('aria-checked', String(b.dataset.liveMode === live_.mode));
  }
  // The first start inside the tap always opens the mic (sets up audio); captions-only then releases it.
  if (live_.mode === 'captions') {
    if (fromTap && !live.ctx) live.start().then(() => { if (live_.mode === 'captions') live.release(); }).catch(() => {});
    enterCaptions(false);
  } else {
    enterVibrate();
  }
}

function enterVibrate() {
  live_.state = 'vibrate';
  live_.since = performance.now();
  speech.stop();
  live.start().catch((err) => {
    console.warn('Live haptics unavailable', err);
    $('song-time').textContent = 'Mic blocked: no vibration';
    state.speechText = 'Allow the microphone to feel the sound (tap the lock icon in the address bar).';
    lastCaption = '';
    renderCaptions();
  });
  renderLiveStatus();
}

function enterCaptions(cue) {
  live_.state = 'captions';
  live_.since = performance.now();
  live.release(); // free the mic first, then let captions grab it
  if (cue && live.canVibrate) navigator.vibrate([40, 90, 40]); // double tap: "someone is talking"
  speech.start();
  renderLiveStatus();
}

live.onSpeech = () => {
  if (state.mode === 'speech' && live_.mode === 'auto' && live_.state === 'vibrate') enterCaptions(true);
};

function renderLiveStatus() {
  const vib = live_.state === 'vibrate';
  $('song-time').textContent = `${vib ? 'Vibrating' : 'Captions'}${live_.mode === 'auto' ? ' · auto' : ''}`;
  lastCaption = '';
  renderCaptions();
}

function liveLoop() {
  const now = performance.now();
  if (live_.mode === 'auto' && live_.state === 'captions') {
    const idle = now - Math.max(live_.since, speech.lastResultAt || 0);
    if (idle > CAPTION_IDLE_MS || now - live_.since > CAPTION_MAX_MS) enterVibrate();
  }
  renderPulse(live.intensity, live.layer || 'kick');
  if (DEBUG) {
    const s = live.stats;
    const f = (x, n = 1) => (x === undefined ? '-' : x.toFixed(n));
    $('debug').textContent = [
      `mode ${live_.mode}  state ${live_.state} ${((now - live_.since) / 1000).toFixed(1)}s  mic ${live.analyser ? 'on' : 'off'}  hits ${s.hits ?? 0}`,
      `dB ${f(s.db)}  floor ${f(s.floor)}  ceil ${f(s.ceil)}  level ${f(s.level, 2)}`,
      `flux ${f(s.flux, 4)}  thr ${f(s.threshold, 4)}  dip ${f(s.dip)}dB  voice ${s.voiceMs ?? 0}ms`,
      `music ${s.music ? 'yes' : 'no'}  beat ${s.beat ? Math.round(s.beat) + 'ms' : '-'}  periodic ${f(s.periodic, 2)}`,
      `pwm slot ${PWM.slotMs} minon ${PWM.minOnMs}  lead ${Math.round((live.lead || 0) * 1000)} ms  tempo ${s.tempo ? Math.round(60 / s.tempo) : '-'} bpm ${s.locked ? 'locked' : ''}`,
      `speech ${speech.active ? speech.lang : 'off'}  results ${speech.results || 0}  err ${speech.lastError || '-'}`,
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
  $('lang-switch').hidden = !speechMode || !speech.supported;
  document.querySelector('.controls .hint').hidden = speechMode;
  $('live-modes').hidden = !speechMode;
  $('speech-toggle').hidden = speechMode || !speech.supported; // live mode has its own selector
  $('start').textContent = 'START';
  $('start').classList.remove('again');
}

// ---------- Playback ----------

function start(at = 0) {
  // Runs inside the tap handler: the user gesture unlocks vibration.
  state.sync.start(at);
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
  if (finished) { $('start').textContent = 'Play again'; $('start').classList.add('again'); }
}

function leavePlayer() {
  stop();
  toggleSpeech(false);
  state.mode = 'song';
  show(state.from || 'stages');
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
    const next = state.queue?.shift();
    stop({ finished: !next });
    // A stage's set list carries on: the next song starts on its own (vibration is already unlocked).
    if (next) openSong(next.id, next).then(() => start(0));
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

// Songs show no clock under the title (the line is Live mode's status only).
function renderTime() {
  if (state.mode === 'song') $('song-time').textContent = '';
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
  if (state.mode === 'speech') {
    // Last caption stays readable while the mic is back on vibration.
    const vib = live_.state === 'vibrate';
    current = state.speechText || (vib ? '' : 'Listening…');
    next = vib ? '♪ Vibrating. Captions return when someone talks.' : '';
  } else if (speech.active) {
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

// Caption language (Web Speech): English on every visit; the Live mode page switches to Romanian.
function setLang(code) {
  speech.setLang(code);
  for (const btn of document.querySelectorAll('[data-lang]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.lang === code));
  }
}

// ---------- Vibration test ----------

function testVibration() {
  const el = $('vibrate-status');
  el.hidden = false;
  if (nativeHaptics) {
    // Apps: one long buzz, then the sample as real layered haptics (with real strength).
    nativeHaptics.playNow({ vibrate: [{ t: 0, ms: 400, i: 1 }], ...shift(sampleLayers(), 0.8) }, PWM.gain ?? 0.8);
    el.className = 'vibrate-status';
    el.textContent = isIOSApp
      ? 'One long buzz, then 2 seconds of beats. Too weak? Pick Strong and test again. Nothing at all? Check Settings → Sounds & Haptics → System Haptics.'
      : 'One long buzz, then 2 seconds of beats. Too weak? Pick Strong and test again. Nothing at all? Check Settings → Sound & vibration → Vibration & haptics → Media vibration.';
    return;
  }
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

/** Moves every event of every layer by `s` seconds. */
function shift(layers, s) {
  return Object.fromEntries(Object.entries(layers).map(([n, ev]) => [n, ev.map((e) => ({ ...e, t: e.t + s }))]));
}

async function requestWakeLock() {
  if (nativeHaptics) return void nativeHaptics.keepAwake(true); // the apps keep the screen on natively
  try {
    state.wakeLock = await navigator.wakeLock?.request('screen');
  } catch (err) {
    console.warn('Wake lock unavailable', err);
  }
}

function releaseWakeLock() {
  if (nativeHaptics) nativeHaptics.keepAwake(false);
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
$('back').addEventListener('click', leavePlayer);
$('nudge-minus').addEventListener('click', () => nudge(-NUDGE_S));
$('nudge-plus').addEventListener('click', () => nudge(NUDGE_S));
$('resync').addEventListener('click', resync);
$('speech-toggle').addEventListener('click', () => toggleSpeech());
for (const b of document.querySelectorAll('[data-live-mode]')) {
  b.addEventListener('click', () => setLiveMode(b.dataset.liveMode));
}
$('speech-only').addEventListener('click', openSpeechOnly);
$('vibrate-test').addEventListener('click', testVibration);
for (const btn of document.querySelectorAll('[data-lang]')) btn.addEventListener('click', () => setLang(btn.dataset.lang));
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

// Settings panel (top right): vibration strength + test.
const settings = $('settings');
for (const btn of document.querySelectorAll('[data-settings-open]')) btn.addEventListener('click', () => settings.showModal());
$('picker-back').addEventListener('click', () => show('stages'));
$('live-card').addEventListener('click', () => { openSpeechOnly(); state.from = 'stages'; });
$('lineup-clear').addEventListener('click', async () => {
  clearCustomLineup();
  const songs = await (await fetch('songs/index.json', { cache: 'no-cache' })).json();
  loadStages(songs);
});
// "Live now" moves on with the clock.
setInterval(() => { if (!$('stages').hidden && state.lineup) renderStages(); }, 30000);
$('settings-close').addEventListener('click', () => settings.close());
settings.addEventListener('click', (e) => { // tap on the dimmed backdrop, outside the panel
  const r = settings.getBoundingClientRect();
  const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  if (e.target === settings && outside) settings.close(); // target check: keyboard clicks report (0, 0)
});
if (!speech.supported) {
  $('speech-toggle').hidden = true;
}
setLang('en-US');
let savedStrength = null;
try { savedStrength = localStorage.getItem('strength'); } catch { /* private mode */ }
applyStrength(savedStrength || 'normal');
if (DEBUG) $('debug').hidden = false;

// Network-first service worker: always the latest deploy when online, last copy when offline.
// The apps load the live site but have no homepage, and skip the service worker (always fresh).
if (isNativeApp) for (const a of document.querySelectorAll('a[href="../"]')) a.removeAttribute('href');
if ('serviceWorker' in navigator && !isNativeApp) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('SW registration failed', err));
}

loadSongList();
