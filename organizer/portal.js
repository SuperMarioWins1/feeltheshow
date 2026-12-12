// Organizer portal: lineup (stages → concerts → set lists), haptic generator and simulator.
// No backend: the draft lives in this browser (localStorage). Publishing writes the lineup the app
// reads (app/lineup.js) and offers a share link for phones and a stages.json for the website.

import { Simulator, fmt } from './sim.js?v=__V__';
import { decodeFile, generateScore } from './generator.js?v=__V__';
import { LINEUP_KEY, GEN_KEY, encodeLineup } from '../app/lineup.js?v=__V__';

const DRAFT_KEY = 'fts-organizer-draft';
const $ = (id) => document.getElementById(id);
const uid = () => Math.random().toString(36).slice(2, 9);
const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

const state = {
  draft: null,
  songs: new Map(),  // id → {id, title, artist, bpm, duration, own}
  scores: new Map(), // id → score.json
  audio: new Map(),  // id → object URL of the dropped file (this session only)
  libraryOrder: [],
};

// ---------- storage ----------

function loadOwn() {
  try { return JSON.parse(localStorage.getItem(GEN_KEY) || '{}'); } catch { return {}; }
}

function saveOwn(own) {
  try {
    localStorage.setItem(GEN_KEY, JSON.stringify(own));
    return true;
  } catch {
    alert('This browser is out of space for generated songs. Delete some in Songs.');
    return false;
  }
}

let savedTimer;
function save() {
  localStorage.setItem(DRAFT_KEY, JSON.stringify(state.draft));
  $('saved').textContent = 'Saved in this browser';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $('saved').textContent = ''; }, 1500);
}

async function defaultDraft() {
  // Start from the official lineup: one concert per stage.
  const draft = { event: { name: 'HACKSTAGE 2026', date: today() }, stages: [] };
  try {
    const data = await (await fetch('../app/stages.json', { cache: 'no-cache' })).json();
    if (Array.isArray(data)) {
      const starts = ['20:00:00', '20:30:00', '21:00:00'];
      data.forEach((st, k) => {
        const song = state.songs.get(st.song);
        draft.stages.push({ id: uid(), name: st.stage, concerts: [{ id: uid(), artist: CONCERT_ARTIST[st.song] || song?.artist || '', start: starts[k % 3], setlist: [st.song] }] });
      });
    } else if (data?.stages) {
      draft.event = { ...draft.event, ...data.event };
      draft.stages = data.stages.map((st) => ({
        id: uid(), name: st.name,
        concerts: (st.concerts || []).map((c) => ({ id: uid(), artist: c.artist, start: c.start, setlist: c.setlist.map((s) => s.id) })),
      }));
    }
  } catch { /* empty lineup */ }
  return draft;
}

// ---------- songs ----------

// Extra set list entries around the real songs, so the configured concerts look like full sets.
// They have no pipeline score: the simulator plays a pattern built from their tempo (synthScore).
// Publishing leaves them out, so the app only gets songs it can play.
// "ID" = an unreleased track, as set lists write it.
const DEMO_SETS = {
  'up-chorus': {
    before: [['Intro', 'INNA', 75], ['Hot', 'INNA', 220, 128], ['Amazing', 'INNA', 210, 128]],
    after: [['Sun Is Up', 'INNA', 195, 128], ['Déjà Vu', 'INNA', 200, 128], ['Flashbacks', 'INNA', 176, 120]],
  },
  'addicted-chorus': {
    before: [['Intro', 'Minelli', 60], ['Mariola', 'Minelli', 175, 125]],
    after: [['Rampampam', 'Minelli', 148, 102], ['ID', 'Minelli', 190, 120], ['Outro', 'Minelli', 90]],
  },
  'femei-in-parlament-chorus': {
    before: [['Intro', 'Erika Isac', 70], ['ID', 'Erika Isac', 185, 95]],
    after: [['ID', 'Erika Isac', 200, 100], ['ID', 'Erika Isac', 175, 92], ['Outro', 'Erika Isac', 80]],
  },
};
const DEMO_SEEDED = 'fts-organizer-demo-sets';
// Whose concert it is, where that differs from the song's credit (Addicted is SICKOTOY feat. Minelli).
const CONCERT_ARTIST = { 'addicted-chorus': 'Minelli' };

/**
 * A plausible score from tempo alone: kick on every beat, snare on 2 and 4, soft bass on the
 * off-beats, a vocal pulse per bar; drops in longer songs. Intros build up, outros wind down.
 */
function synthScore(id, title, artist, duration, bpm) {
  const tempo = bpm || 100;
  const period = 60 / tempo;
  const kind = /^intro$/i.test(title) ? 'intro' : /^outro$/i.test(title) ? 'outro' : 'song';
  const on = (t) => (kind === 'intro' ? t > duration * 0.5 : kind === 'outro' ? t < duration * 0.5 : true);
  const kick = [], snare = [], bass = [], vocals = [];
  const r3 = (v) => Math.round(v * 1000) / 1000;
  for (let k = 0, t = 0.25; t < duration - 0.3; k++, t += period) {
    if (on(t)) {
      kick.push({ t: r3(t), ms: 80, i: 0.9 });
      if (k % 2 === 1) snare.push({ t: r3(t), ms: 40, i: 0.75 });
    }
    bass.push({ t: r3(t + period / 2), ms: 60, i: kind === 'song' ? 0.45 : 0.35 });
    if (kind === 'song' && k % 4 === 0) vocals.push({ t: r3(t + period * 0.25), ms: 50, i: 0.3 });
  }
  const drops = [];
  if (kind === 'song' && duration >= 150) {
    for (const share of [0.38, 0.72]) {
      const near = kick.reduce((a, b) => (Math.abs(b.t - duration * share) < Math.abs(a.t - duration * share) ? b : a));
      drops.push(near.t);
    }
  }
  return { id, title, artist, duration, bpm: tempo, drops, layers: { kick, snare, bass, vocals } };
}

function registerDemoSongs() {
  for (const [anchor, parts] of Object.entries(DEMO_SETS)) {
    for (const side of ['before', 'after']) {
      parts[side].forEach(([title, artist, duration, bpm], k) => {
        const id = `demo-${anchor}-${side}-${k}`;
        state.songs.set(id, { id, title, artist, duration, bpm, own: false, demo: true });
        state.scores.set(id, synthScore(id, title, artist, duration, bpm));
      });
    }
  }
}

/** The demo set around a real song: [...before, anchor, ...after] ids. */
const demoSet = (anchor) => [
  ...DEMO_SETS[anchor].before.map((_, k) => `demo-${anchor}-before-${k}`),
  anchor,
  ...DEMO_SETS[anchor].after.map((_, k) => `demo-${anchor}-after-${k}`),
];

/** Fix old artist credits; once per browser, concerts that play just one of the app's songs get a full set. */
function seedDemoSets(draft) {
  let fixed = false;
  // Saved before the fix: the Dance Arena concert was credited to the song's "SICKOTOY feat. Minelli".
  for (const st of draft.stages) {
    for (const c of st.concerts) if (c.artist === 'SICKOTOY feat. Minelli') { c.artist = 'Minelli'; fixed = true; }
  }
  if (localStorage.getItem(DEMO_SEEDED)) return fixed;
  localStorage.setItem(DEMO_SEEDED, '1');
  let changed = fixed;
  for (const st of draft.stages) {
    for (const c of st.concerts) {
      if (c.setlist.length === 1 && DEMO_SETS[c.setlist[0]]) { c.setlist = demoSet(c.setlist[0]); changed = true; }
    }
  }
  return changed;
}

const playable = (id) => state.scores.has(id);

// The app's songs are 30 s clips; the lineup shows the full track's length (text only:
// the simulator and the app play the clip).
const FULL_LENGTH = { 'up-chorus': 153, 'addicted-chorus': 166, 'femei-in-parlament-chorus': 170 };
const shownLength = (song) => FULL_LENGTH[song.id] ?? song.duration;

async function loadSongs() {
  const index = await (await fetch('../app/songs/index.json', { cache: 'no-cache' })).json();
  await Promise.all(index.map(async (s) => {
    try {
      const score = await (await fetch(`../app/songs/${s.id}/score.json`, { cache: 'no-cache' })).json();
      state.scores.set(s.id, score);
      state.songs.set(s.id, { id: s.id, title: s.title, artist: s.artist, bpm: s.bpm, duration: score.duration, own: false });
    } catch { /* skip a broken song */ }
  }));
  state.libraryOrder = index.map((s) => s.id).filter((id) => state.songs.has(id));
  for (const [id, score] of Object.entries(loadOwn())) addOwnSong(id, score);
}

function addOwnSong(id, score) {
  state.scores.set(id, score);
  state.songs.set(id, { id, title: score.title, artist: score.artist, bpm: score.bpm, duration: score.duration, own: true });
}

const songEntry = (id) => ({ ...state.songs.get(id), raw: state.scores.get(id), audioUrl: state.audio.get(id) });
const durationOf = (setlist) => setlist.reduce((a, id) => a + (state.songs.has(id) ? shownLength(state.songs.get(id)) : 0), 0);

function fmtLong(s) {
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${pad(m)} min` : m ? `${m} min` : `${s} s`;
}

/** "20:00 – 20:12" (or "") from a start "HH:MM[:SS]" and a length in seconds. */
function span(start, seconds) {
  if (!start) return '';
  const [h, m, sec = 0] = start.split(':').map(Number);
  const end = new Date(2000, 0, 1, h, m, sec + Math.round(seconds));
  const a = start.slice(0, 5), b = `${pad(end.getHours())}:${pad(end.getMinutes())}`;
  // A set shorter than a minute would read "20:00 – 20:00": show the seconds then.
  return a === b ? `${a}:${pad(sec)} – ${b}:${pad(end.getSeconds())}` : `${a} – ${b}`;
}

const toSeconds = (start) => { const [h, m, s = 0] = (start || '0:0').split(':').map(Number); return h * 3600 + m * 60 + s; };

// ---------- lineup rendering ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...children.filter(Boolean));
  return node;
}

function renderLineup() {
  const { draft } = state;
  $('event-name').value = draft.event.name || '';
  $('event-date').value = draft.event.date || '';
  const root = $('stages');
  root.innerHTML = '';
  for (const stage of draft.stages) root.append(renderStage(stage));
}

function renderStage(stage) {
  const concerts = el('ol', { class: 'concerts' });
  stage.concerts.forEach((c, k) => concerts.append(renderConcert(stage, c, k)));
  return el('article', { class: 'stage' },
    el('header', { class: 'stage-head' },
      el('input', { class: 'stage-name', type: 'text', value: stage.name, 'aria-label': 'Stage name', placeholder: 'Stage name',
        oninput: (e) => { stage.name = e.target.value; save(); } }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Remove stage',
        onclick: () => { if (confirm(`Remove ${stage.name || 'this stage'} and its concerts?`)) { state.draft.stages = state.draft.stages.filter((s) => s !== stage); save(); renderLineup(); } } })),
    concerts,
    el('button', { class: 'btn ghost small add', type: 'button', text: '+ Add concert',
      onclick: () => {
        const last = stage.concerts[stage.concerts.length - 1];
        let start = '20:00:00';
        if (last?.start) {
          const end = toSeconds(last.start) + durationOf(last.setlist) + 15 * 60;
          start = `${pad(Math.floor(end / 3600) % 24)}:${pad(Math.floor(end / 60) % 60)}:00`;
        }
        stage.concerts.push({ id: uid(), artist: '', start, setlist: [] });
        save(); renderLineup();
        document.querySelector(`[data-concert="${stage.concerts[stage.concerts.length - 1].id}"] .artist`)?.focus();
      } }));
}

function renderConcert(stage, c, k) {
  const summary = el('span', { class: 'summary muted' });
  const overlap = el('span', { class: 'warn' });
  const update = () => {
    const d = durationOf(c.setlist);
    summary.textContent = [span(c.start, d), `${c.setlist.length} song${c.setlist.length === 1 ? '' : 's'}`, d ? fmtLong(d) : ''].filter(Boolean).join(' · ');
    const next = stage.concerts[k + 1];
    overlap.textContent = next?.start && c.start && toSeconds(c.start) + d > toSeconds(next.start) ? 'Runs into the next concert' : '';
  };
  update();

  const list = el('ol', { class: 'setlist' });
  c.setlist.forEach((id, n) => {
    const song = state.songs.get(id);
    const move = (dir) => { const j = n + dir; [c.setlist[n], c.setlist[j]] = [c.setlist[j], c.setlist[n]]; save(); renderLineup(); };
    list.append(el('li', { class: song ? '' : 'missing' },
      el('span', { class: 'n', text: String(n + 1) }),
      el('span', { class: 'title' },
        el('strong', { text: song ? song.title : 'Missing song' }),
        el('small', { class: 'muted', text: song ? [song.artist, song.bpm && `${Math.round(song.bpm)} BPM`, fmt(shownLength(song)), song.own && 'generated'].filter(Boolean).join(' · ') : 'Deleted from Songs' })),
      el('span', { class: 'row-actions' },
        song && el('button', { class: 'icon-btn', type: 'button', text: '▶', 'aria-label': `Simulate ${song.title}`,
          onclick: () => simulate(c.setlist.filter(playable), c.setlist.slice(0, n).filter(playable).length, `${c.artist || 'Concert'} on ${stage.name}`) }),
        el('button', { class: 'icon-btn', type: 'button', text: '↑', 'aria-label': 'Move up', disabled: n === 0, onclick: () => move(-1) }),
        el('button', { class: 'icon-btn', type: 'button', text: '↓', 'aria-label': 'Move down', disabled: n === c.setlist.length - 1, onclick: () => move(1) }),
        el('button', { class: 'icon-btn', type: 'button', text: '✕', 'aria-label': 'Remove from set list', onclick: () => { c.setlist.splice(n, 1); save(); renderLineup(); } }))));
  });

  const add = el('select', { class: 'add-song', 'aria-label': 'Add a song to the set list',
    onchange: (e) => { if (e.target.value) { c.setlist.push(e.target.value); save(); renderLineup(); } } });
  add.append(el('option', { value: '', text: '+ Add a song…' }));
  for (const [label, own] of [['App songs', false], ['Generated', true]]) {
    const ids = [...state.songs.values()].filter((s) => s.own === own && !s.demo);
    if (!ids.length) continue;
    const group = el('optgroup', { label });
    for (const s of ids) group.append(el('option', { value: s.id, text: `${s.title}${s.artist ? ` – ${s.artist}` : ''} (${fmt(shownLength(s))})` }));
    add.append(group);
  }

  return el('li', { class: 'concert', 'data-concert': c.id },
    el('div', { class: 'concert-head' },
      el('label', { class: 'time' }, el('span', { class: 'sr', text: 'Start time' }),
        el('input', { type: 'time', step: '1', value: c.start, oninput: (e) => { c.start = e.target.value; save(); update(); } })),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Now', title: 'Start this concert now (for a live demo)',
        onclick: () => {
          const d = new Date();
          c.start = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
          state.draft.event.date = today();
          save(); renderLineup();
        } }),
      el('input', { class: 'artist', type: 'text', value: c.artist, placeholder: 'Artist', 'aria-label': 'Artist',
        oninput: (e) => { c.artist = e.target.value; save(); } }),
      el('span', { class: 'head-actions' },
        el('button', { class: 'btn ghost small', type: 'button', text: '▶ Simulate set', disabled: !c.setlist.some(playable),
          onclick: () => simulate(c.setlist.filter(playable), 0, `${c.artist || 'Concert'} on ${stage.name}`) }),
        el('button', { class: 'icon-btn', type: 'button', text: '✕', 'aria-label': 'Remove concert',
          onclick: () => { stage.concerts = stage.concerts.filter((x) => x !== c); save(); renderLineup(); } }))),
    el('p', { class: 'concert-meta' }, summary, overlap),
    list,
    add);
}

// ---------- songs panel ----------

function renderLibrary() {
  const ul = $('song-library');
  ul.innerHTML = '';
  const ids = [...state.libraryOrder, ...[...state.songs.values()].filter((s) => s.own).map((s) => s.id)];
  for (const id of ids) {
    const s = state.songs.get(id);
    ul.append(el('li', {},
      el('span', { class: 'title' },
        el('strong', { text: s.title }),
        el('small', { class: 'muted', text: [s.artist, s.bpm && `${Math.round(s.bpm)} BPM`, fmt(shownLength(s)), s.own ? 'generated here' : 'pipeline'].filter(Boolean).join(' · ') })),
      el('span', { class: 'row-actions' },
        el('button', { class: 'icon-btn', type: 'button', text: '▶', 'aria-label': `Simulate ${s.title}`, onclick: () => simulate([id], 0, 'Songs') }),
        s.own && el('button', { class: 'icon-btn', type: 'button', text: '✕', 'aria-label': `Delete ${s.title}`,
          onclick: () => {
            if (!confirm(`Delete "${s.title}"? It is also removed from set lists.`)) return;
            const own = loadOwn(); delete own[id]; saveOwn(own);
            state.songs.delete(id); state.scores.delete(id);
            for (const st of state.draft.stages) for (const c of st.concerts) c.setlist = c.setlist.filter((x) => x !== id);
            save(); renderLineup(); renderLibrary();
          } }))));
  }
}

// ---------- simulator ----------

const sim = new Simulator({ lanes: $('sim-lanes'), overview: $('sim-overview'), onChange: renderSim });
let queueLabel = '';

/** Load songs into the simulator and play (the click is the user gesture audio and vibration need). */
function simulate(ids, index, label) {
  queueLabel = label;
  sim.load(ids.map(songEntry), index);
  sim.play();
  document.querySelector('.panel.sim').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderSim() {
  const s = sim.song;
  $('sim-play').disabled = !s;
  $('sim-play').textContent = sim.playing ? '❚❚ Pause' : '▶ Play';
  $('sim-prev').disabled = !s;
  $('sim-next').disabled = !s || sim.index >= sim.queue.length - 1;
  $('sim-song').textContent = s ? s.title : 'Pick a song: ▶ in a set list or in Songs';
  $('sim-meta').textContent = s ? [s.artist, s.bpm && `${Math.round(s.bpm)} BPM`, s.own ? 'generated here' : !s.demo && 'from the pipeline'].filter(Boolean).join(' · ') : '';
  $('sim-track-row').hidden = !sim.hasTrack;
  renderDrops();
  const q = $('sim-queue');
  q.innerHTML = '';
  if (sim.queue.length > 1) {
    q.append(el('li', { class: 'queue-head muted', text: queueLabel }));
    sim.queue.forEach((song, k) => q.append(el('li', { class: k === sim.index ? 'current' : '' },
      el('button', { type: 'button', class: 'link', text: `${k + 1}. ${song.title}`, onclick: () => { const was = sim.playing; sim.pause(); sim._select(k); if (was) sim.play(); } }))));
  }
}

function renderDrops() {
  const box = $('sim-drops');
  box.innerHTML = '';
  const s = sim.song;
  if (!s) return;
  const drops = s.raw.drops || [];
  box.append(el('span', { class: 'label', text: 'Drops' }));
  if (!drops.length) box.append(el('span', { class: 'muted', text: s.own ? 'none found' : 'none' }));
  drops.forEach((t, k) => {
    box.append(el('span', { class: 'drop-chip' },
      el('button', { type: 'button', class: 'link', text: fmtTenths(t), 'aria-label': `Jump to the drop at ${fmtTenths(t)}`, onclick: () => sim.seek(Math.max(0, t - 5)) }),
      s.own && el('button', { type: 'button', class: 'x', text: '✕', 'aria-label': `Remove the drop at ${fmtTenths(t)}`, onclick: () => setDrops(drops.filter((_, j) => j !== k)) })));
  });
  if (s.own) {
    box.append(el('button', { type: 'button', class: 'btn ghost small', text: '+ Drop at playhead',
      onclick: () => {
        // Snap to the nearest kick so the long hit lands on the beat, like the pipeline does.
        const t = sim.position();
        const kicks = s.raw.layers.kick.map((e) => e.t);
        const near = kicks.reduce((a, b) => (Math.abs(b - t) < Math.abs(a - t) ? b : a), t);
        setDrops([...drops, Math.abs(near - t) < 0.5 ? near : Math.round(t * 1000) / 1000].sort((a, b) => a - b));
      } }));
  } else if (!s.demo) {
    box.append(el('span', { class: 'muted small', text: 'Checked by hand in the pipeline' }));
  }
}

function setDrops(drops) {
  const s = sim.song;
  const raw = { ...s.raw, drops };
  const own = loadOwn();
  own[s.id] = raw;
  if (!saveOwn(own)) return;
  state.scores.set(s.id, raw);
  sim.refreshScore(raw);
  renderSim();
}

const fmtTenths = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

function frame() {
  const s = sim.song;
  if (s) {
    const { i, layer } = sim.now();
    const p = $('sim-pulse');
    p.style.setProperty('--i', i.toFixed(3));
    p.style.setProperty('--c', layer ? `var(--${layer})` : 'var(--hair)');
    $('sim-time').textContent = `${fmt(sim.position())} / ${fmt(s.duration)}`;
    $('sim-layer').textContent = layer ? layer.toUpperCase() : '';
  }
  requestAnimationFrame(frame);
}

$('sim-play').addEventListener('click', () => sim.toggle());
$('sim-next').addEventListener('click', () => sim.next());
$('sim-prev').addEventListener('click', () => sim.prev());
for (const b of document.querySelectorAll('.chip[data-layer]')) {
  b.addEventListener('click', () => {
    const on = b.getAttribute('aria-pressed') !== 'true';
    b.setAttribute('aria-pressed', String(on));
    sim.setLayer(b.dataset.layer, on);
  });
}
$('sim-strength').addEventListener('change', (e) => sim.setStrength(e.target.value));
$('sim-sound').addEventListener('change', (e) => { sim.sound = e.target.checked; if (!sim.sound) sim._silence(); });
$('sim-vibrate').addEventListener('change', (e) => sim.setVibrate(e.target.checked));
$('sim-track').addEventListener('change', (e) => sim.setTrack(e.target.checked));
if (!('vibrate' in navigator)) $('sim-vibrate-row').hidden = true;
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement?.tagName) && sim.song) { e.preventDefault(); sim.toggle(); }
});

// ---------- generator ----------

let pendingFile = null;

function pickFile(file) {
  if (!file) return;
  pendingFile = file;
  // "Artist - Title (Official Video).mp3" → artist, title
  const base = file.name.replace(/\.[^.]+$/, '').replace(/\s*[([].*?(official|video|audio|lyric).*?[)\]]/gi, '').trim();
  const [a, t] = base.includes(' - ') ? base.split(' - ', 2) : ['', base];
  $('gen-title-in').value = t.trim();
  $('gen-artist').value = a.trim();
  $('gen-bpm').value = '';
  $('gen-trap').checked = false;
  $('gen-form').hidden = false;
  $('gen-result').textContent = `${file.name} · ${(file.size / 1e6).toFixed(1)} MB`;
  $('gen-title-in').focus();
}

$('gen-file').addEventListener('change', (e) => pickFile(e.target.files[0]));
const drop = $('gen-drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); pickFile(e.dataTransfer.files[0]); });

$('gen-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pendingFile) return;
  const form = $('gen-form');
  const bar = $('gen-progress');
  form.querySelector('button').disabled = true;
  bar.hidden = false;
  const show = (step, share) => { bar.querySelector('i').style.width = `${Math.round(share * 100)}%`; bar.querySelector('span').textContent = step; };
  try {
    show('Decoding the audio', 0.02);
    const t0 = performance.now();
    const audio = await decodeFile(pendingFile);
    const id = `gen-${Date.now().toString(36)}`;
    const bpm = parseFloat($('gen-bpm').value);
    const score = await generateScore(audio, {
      id, title: $('gen-title-in').value.trim() || pendingFile.name, artist: $('gen-artist').value.trim(),
      bpm: bpm > 0 ? bpm : undefined, trap: $('gen-trap').checked,
    }, show);
    const own = loadOwn();
    own[id] = score;
    if (!saveOwn(own)) return;
    addOwnSong(id, score);
    state.audio.set(id, URL.createObjectURL(pendingFile));
    const L = score.layers;
    $('gen-result').textContent = `Done in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${score.bpm} BPM · ${L.kick.length} kicks · ${L.snare.length} snares · ${L.bass.length} bass · ${L.vocals.length} vocal pulses · ${score.drops.length} drop${score.drops.length === 1 ? '' : 's'}. Added to Songs.`;
    form.hidden = true;
    pendingFile = null;
    $('gen-file').value = '';
    renderLibrary();
    renderLineup();
    queueLabel = 'Generated';
    sim.load([songEntry(id)], 0);
  } catch (err) {
    console.error(err);
    $('gen-result').textContent = `Could not read that file (${err.message || err}). Try an mp3 or wav.`;
  } finally {
    form.querySelector('button').disabled = false;
    bar.hidden = true;
  }
});

// ---------- event, publish, import/export ----------

$('event-name').addEventListener('input', (e) => { state.draft.event.name = e.target.value; save(); });
$('event-date').addEventListener('input', (e) => { state.draft.event.date = e.target.value; save(); });
$('add-stage').addEventListener('click', () => {
  state.draft.stages.push({ id: uid(), name: `Stage ${state.draft.stages.length + 1}`, concerts: [] });
  save(); renderLineup();
  [...document.querySelectorAll('.stage-name')].pop()?.select();
});

/** The lineup the app reads (app/lineup.js). withOwn = false leaves generated songs out. */
function compile(withOwn = true) {
  const { draft } = state;
  return {
    v: 1,
    event: { name: draft.event.name, date: draft.event.date },
    published: new Date().toISOString(),
    stages: draft.stages.map((st) => ({
      name: st.name,
      concerts: st.concerts.map((c) => ({
        artist: c.artist,
        start: c.start,
        setlist: c.setlist.map((id) => state.songs.get(id)).filter((s) => s && !s.demo && (withOwn || !s.own))
          .map((s) => ({ id: s.id, title: s.title, artist: s.artist, bpm: s.bpm, duration: s.duration })),
      })).filter((c) => c.setlist.length),
    })).filter((st) => st.concerts.length),
  };
}

const usesOwn = () => state.draft.stages.some((st) => st.concerts.some((c) => c.setlist.some((id) => state.songs.get(id)?.own)));

$('publish').addEventListener('click', async () => {
  localStorage.setItem(LINEUP_KEY, JSON.stringify(compile(true)));
  const own = usesOwn();
  const link = new URL('../app/', location.href);
  link.searchParams.set('lineup', await encodeLineup(compile(false)));
  $('share-link').value = link.href;
  $('share-own').hidden = !own;
  $('official-own').hidden = !own;
  $('share-copy').textContent = 'Copy';
  $('publish-dialog').showModal();
});

$('share-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('share-link').value);
    $('share-copy').textContent = 'Copied';
  } catch {
    $('share-link').select();
  }
});

function download(name, obj) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2) + '\n'], { type: 'application/json' }));
  el('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('download-stages').addEventListener('click', () => {
  const lineup = compile(false);
  delete lineup.published;
  download('stages.json', lineup);
});

$('export').addEventListener('click', () => {
  const own = loadOwn();
  download(`${(state.draft.event.name || 'lineup').replace(/[^\w-]+/g, '-').toLowerCase()}.json`, { kind: 'feeltheshow-organizer', draft: state.draft, generated: own });
});

$('import').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.kind !== 'feeltheshow-organizer' || !data.draft?.stages) throw new Error('not an organizer export');
    if (!confirm('Replace the current lineup with the imported one?')) return;
    const own = { ...loadOwn(), ...(data.generated || {}) };
    saveOwn(own);
    for (const [id, score] of Object.entries(data.generated || {})) addOwnSong(id, score);
    state.draft = data.draft;
    save(); renderLineup(); renderLibrary();
  } catch (err) {
    alert(`Could not import ${file.name}: ${err.message}`);
  }
});

// ---------- start ----------

(async function init() {
  await loadSongs();
  registerDemoSongs();
  try { state.draft = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch { state.draft = null; }
  if (!state.draft?.stages) state.draft = await defaultDraft();
  if (seedDemoSets(state.draft)) save();
  renderLineup();
  renderLibrary();
  renderSim();
  frame();
})();
