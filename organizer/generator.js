// Haptic generator in the browser: an audio file → a score.json like pipeline/score.py writes.
// Same recipe as the pipeline (beat grid → kick/snare on the grid, onsets for bass/vocals, drops),
// but on frequency bands of the full mix instead of Demucs stems, so it is a preview: kicks and
// snares come out close to the pipeline, bass and vocals are rougher. The audio never leaves the device.

const SR = 22050;
const HOP = 128;               // ~5.8 ms frames, like the pipeline
const FPS = SR / HOP;
const WIN = 512;               // level window per frame
const KICK_MS = 80, SNARE_MS = 40, BASS_MS = 60, VOCAL_MS = 50;
const SNAP_S = 0.04;           // a grid beat snaps to the real attack within ±40 ms
const PRESENT = 0.3;           // "plays on this beat" = ≥ 30 % of its loud level (p95)
const DUCK_BEFORE = 0.03, DUCK_AFTER = 0.06; // no bass/vocal pulse right around a kick/snare
const DROP_MIN_S = 20;

// Two stacked 2nd-order filters per edge: steep enough to split the mix into rough "stems".
const BANDS = {
  low: [['highpass', 35], ['lowpass', 120], ['lowpass', 120]],          // kick body
  bass: [['highpass', 60], ['highpass', 60], ['lowpass', 250], ['lowpass', 250]],
  body: [['highpass', 150], ['highpass', 150], ['lowpass', 400], ['lowpass', 400]], // snare body
  crack: [['highpass', 1000], ['highpass', 1000], ['lowpass', 5000]],   // snare crack
  vocal: [['highpass', 300], ['highpass', 300], ['lowpass', 3000], ['lowpass', 3000]],
  mix: [],
};

/** Decode an audio file (mp3, wav, m4a, flac…) with the browser's decoder. */
export async function decodeFile(file) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  try {
    return await ctx.decodeAudioData(await file.arrayBuffer());
  } finally {
    ctx.close();
  }
}

/** Mono, resampled to SR, through a filter chain (OfflineAudioContext does all three). */
async function renderBand(audio, chain) {
  const ctx = new OfflineAudioContext(1, Math.ceil(audio.duration * SR), SR);
  const src = ctx.createBufferSource();
  src.buffer = audio;
  let node = src;
  for (const [type, f] of chain) {
    const b = ctx.createBiquadFilter();
    b.type = type;
    b.frequency.value = f;
    b.Q.value = Math.SQRT1_2;
    node.connect(b);
    node = b;
  }
  node.connect(ctx.destination);
  src.start();
  return (await ctx.startRendering()).getChannelData(0);
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = Float32Array.from(arr).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
}

/** RMS level per frame (prefix sums: one pass). */
function levels(y) {
  const n = Math.max(1, Math.floor((y.length - WIN) / HOP) + 1);
  const cum = new Float64Array(y.length + 1);
  for (let k = 0; k < y.length; k++) cum[k + 1] = cum[k] + y[k] * y[k];
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    const a = f * HOP, b = Math.min(y.length, a + WIN);
    out[f] = Math.sqrt((cum[b] - cum[a]) / Math.max(1, b - a));
  }
  return out;
}

/** Onset strength: rise of the compressed level over ~12 ms (attacks, not sustain). */
function onsetEnv(lvl) {
  const ref = percentile(lvl, 99) || 1;
  const c = lvl.map((v) => Math.log1p((100 * v) / ref));
  const out = new Float32Array(c.length);
  for (let k = 2; k < c.length; k++) out[k] = Math.max(0, c[k] - Math.max(c[k - 1] * 0.5 + c[k - 2] * 0.5, c[k - 2]));
  return out;
}

/** Largest value of env within ±r frames of time t. */
function around(env, t, r = 2) {
  const k = Math.round(t * FPS);
  let m = 0;
  for (let j = Math.max(0, k - r); j <= Math.min(env.length - 1, k + r); j++) m = Math.max(m, env[j]);
  return m;
}

/** Mean level in [t + a, t + b) seconds. */
function windowLevel(lvl, t, a, b) {
  const s = Math.max(0, Math.floor((t + a) * FPS)), e = Math.min(lvl.length, Math.ceil((t + b) * FPS));
  let sum = 0;
  for (let k = s; k < e; k++) sum += lvl[k];
  return e > s ? sum / (e - s) : 0;
}

/** Tempo from the autocorrelation of the kick onsets, 70–180 BPM, gently preferring ~120. */
function estimatePeriod(env) {
  const minLag = Math.round((60 / 180) * FPS), maxLag = Math.round((60 / 70) * FPS);
  let best = -1, bestLag = Math.round(0.5 * FPS);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    for (let k = lag; k < env.length; k++) s += env[k] * env[k - lag];
    const bpm = (60 * FPS) / lag;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
    if (s * prior > best) { best = s * prior; bestLag = lag; }
  }
  return bestLag / FPS;
}

/** Constant-tempo grid: search tempo ±2 % and phase for the most onset strength on the beats. */
function beatGrid(env, duration, bpmHint) {
  const p0 = bpmHint ? 60 / bpmHint : estimatePeriod(env);
  let best = [-1, p0, 0];
  for (let period = p0 * 0.98; period <= p0 * 1.02; period += 0.0001) {
    const n = Math.floor(duration / period);
    for (let ph = 0; ph < period * FPS; ph++) {
      let s = 0;
      for (let b = 0; b < n; b++) {
        const k = Math.round(ph + b * period * FPS);
        if (k >= env.length) break;
        s += env[k];
      }
      if (s > best[0]) best = [s, period, ph / FPS];
    }
  }
  const [, period, phase] = best;
  const beats = [];
  for (let t = phase; t < duration; t += period) beats.push(t);
  return { beats, bpm: 60 / period };
}

/** Move a grid time to the strongest attack within ±SNAP_S, if it is a real one. */
function snap(t, env, ref) {
  const a = Math.max(0, Math.floor((t - SNAP_S) * FPS)), b = Math.min(env.length - 1, Math.ceil((t + SNAP_S) * FPS));
  let k = a;
  for (let j = a; j <= b; j++) if (env[j] > env[k]) k = j;
  return env[k] >= 0.3 * ref ? k / FPS : t;
}

/** Note/phrase starts: local peaks, strongest first, at least minGap apart; weak ones dropped. */
function onsets(env, ms, minGap, keepRatio, iLo, iHi) {
  const peaks = [];
  for (let k = 3; k < env.length - 3; k++) {
    const v = env[k];
    if (v <= 0) continue;
    let isMax = true;
    for (let j = k - 3; j <= k + 3; j++) if (env[j] > v || (env[j] === v && j < k)) { isMax = false; break; }
    if (isMax) peaks.push(k);
  }
  if (!peaks.length) return [];
  const ref = percentile(peaks.map((k) => env[k]), 95) || 1;
  const kept = [];
  const byStrength = [...peaks].sort((a, b) => env[b] - env[a]);
  const times = [];
  for (const k of byStrength) {
    const s = env[k] / ref;
    if (s < keepRatio) break;
    const t = k / FPS;
    if (times.some((u) => Math.abs(u - t) < minGap)) continue;
    times.push(t);
    kept.push({ t: round(t, 3), ms, i: round(iLo + (iHi - iLo) * Math.min(1, s), 2) });
  }
  return kept.sort((a, b) => a.t - b.t);
}

function detectDrops(mixLvl, kicks, duration) {
  // Mean level per 0.5 s, then the pipeline's rule: loud, kick-dense 4 s after a quieter, sparser 4 s.
  const per = Math.round(0.5 * FPS);
  const rms = [];
  for (let k = 0; k + per <= mixLvl.length; k += per) {
    let s = 0;
    for (let j = k; j < k + per; j++) s += mixLvl[j];
    rms.push(s / per);
  }
  const kt = kicks.map((e) => e.t);
  const count = (a, b) => kt.filter((t) => t >= a && t < b).length;
  const loud = percentile(rms, 60);
  const cands = [];
  for (let k = 8; k < rms.length - 8; k++) {
    const t = k * 0.5;
    const before = rms.slice(k - 8, k).reduce((a, b) => a + b, 0) / 8;
    const after = rms.slice(k, k + 8).reduce((a, b) => a + b, 0) / 8;
    if (after < loud || t < DROP_MIN_S || t > duration - 8) continue;
    cands.push([(after / (before + 1e-6)) * ((count(t, t + 4) + 1) / (count(t - 4, t) + 1)), t]);
  }
  cands.sort((a, b) => b[0] - a[0]);
  const picked = [];
  for (const [score, t] of cands) {
    if (score < 2) break;
    if (picked.every((p) => Math.abs(p - t) > 20)) picked.push(t);
    if (picked.length === 3) break;
  }
  return picked.sort((a, b) => a - b).map((t) => {
    const near = kt.filter((u) => Math.abs(u - t) < 1);
    return round(near.length ? near.reduce((a, b) => (Math.abs(b - t) < Math.abs(a - t) ? b : a)) : t, 3);
  });
}

const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

/**
 * Generate a score from decoded audio.
 * @param {AudioBuffer} audio
 * @param {{id:string, title:string, artist?:string, bpm?:number, trap?:boolean}} meta
 *   bpm: tempo hint (searched ±2 %); trap: kicks are 808 hits on an eighth-note grid (hip-hop/trap)
 * @param {(step:string, share:number)=>void} progress
 */
export async function generateScore(audio, meta, progress = () => {}) {
  const tick = () => new Promise((r) => setTimeout(r, 0)); // let the progress bar paint
  const duration = round(audio.duration, 2);
  const y = {};
  const names = Object.keys(BANDS);
  for (let k = 0; k < names.length; k++) {
    progress(`Splitting the mix (${names[k]})`, (k / names.length) * 0.6);
    await tick();
    y[names[k]] = await renderBand(audio, BANDS[names[k]]);
  }
  progress('Measuring', 0.62);
  await tick();
  const lvl = {}, env = {};
  for (const n of names) { lvl[n] = levels(y[n]); env[n] = onsetEnv(lvl[n]); }

  progress('Finding the beat grid', 0.7);
  await tick();
  const { beats, bpm } = beatGrid(env.low, duration, meta.bpm);

  progress('Kick and snare on the grid', 0.85);
  await tick();
  let kick;
  if (meta.trap) {
    const half = 30 / bpm;
    const steps = beats.flatMap((t) => [t, t + half]).filter((t) => t < duration - 0.1);
    const att = steps.map((t) => around(env.bass, t));
    const ref = percentile(att, 95) || 1;
    const envRef = percentile(env.bass, 99);
    kick = steps.flatMap((t, k) => (att[k] >= 0.2 * ref
      ? [{ t: round(snap(t, env.bass, envRef), 3), ms: KICK_MS, i: round(0.75 + 0.25 * Math.min(1, att[k] / ref), 2) }] : []));
  } else {
    const att = beats.map((t) => around(env.low, t));
    const level = beats.map((t) => windowLevel(lvl.low, t, -0.01, 0.07));
    const aRef = percentile(att, 95) || 1, lRef = percentile(level, 95) || 1, envRef = percentile(env.low, 99);
    kick = beats.flatMap((t, k) => (att[k] >= PRESENT * aRef && level[k] >= PRESENT * lRef
      ? [{ t: round(snap(t, env.low, envRef), 3), ms: KICK_MS, i: round(0.75 + 0.25 * Math.min(1, att[k] / aRef), 2) }] : []));
  }

  // Snare: the backbeat. Of the two halves (even / odd beats) it is the one with more snare body
  // (150–400 Hz) and less kick than the other: kick on 1 and 3, snare on 2 and 4. On the backbeat,
  // a snare is where body and crack both hit.
  const crackAtt = beats.map((t) => around(env.crack, t));
  const body = beats.map((t) => windowLevel(lvl.body, t, 0.01, 0.1));
  const lowAtt = beats.map((t) => around(env.low, t));
  const share = (arr, p) => {
    let mine = 0, all = 0;
    arr.forEach((v, k) => { all += v; if (k % 2 === p) mine += v; });
    return all > 0 ? mine / all : 0.5;
  };
  const parity = share(body, 1) - share(lowAtt, 1) >= share(body, 0) - share(lowAtt, 0) ? 1 : 0;
  const onBack = beats.map((_, k) => k % 2 === parity);
  const bRef = percentile(body.filter((_, k) => onBack[k]), 95) || 1;
  const cRef = percentile(crackAtt.filter((_, k) => onBack[k]), 95) || 1;
  const bodyEnv = onsetEnv(lvl.body), bodyRef = percentile(bodyEnv, 99);
  // Body is the reliable part in a full mix; crack only rescues a thin snare (claps, rimshots).
  const snare = beats.flatMap((t, k) => (onBack[k] && (body[k] >= 0.5 * bRef || crackAtt[k] >= 0.6 * cRef)
    ? [{ t: round(snap(t, bodyEnv, bodyRef), 3), ms: SNARE_MS, i: round(Math.min(0.9, Math.max(0.6, body[k] / bRef)), 2) }] : []));

  progress('Bass notes and vocal phrases', 0.92);
  await tick();
  const hits = [...kick, ...snare].map((e) => e.t).sort((a, b) => a - b);
  const clear = (e) => !hits.some((h) => e.t > h - DUCK_BEFORE && e.t < h + DUCK_AFTER);
  const bass = onsets(env.bass, BASS_MS, 0.15, 0.35, 0.35, 0.6).filter(clear);
  const vocals = onsets(env.vocal, VOCAL_MS, 0.3, 0.5, 0.25, 0.4).filter(clear);

  progress('Drops', 0.97);
  await tick();
  const drops = detectDrops(lvl.mix, kick, duration);
  progress('Done', 1);

  return {
    id: meta.id,
    title: meta.title,
    artist: meta.artist || '',
    duration,
    bpm: round(bpm, 2),
    drops,
    layers: { kick, snare, bass, vocals },
    source: 'organizer-portal',
  };
}
