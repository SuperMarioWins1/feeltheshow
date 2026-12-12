# Feel the Show

Haptic concert app for deaf and hard-of-hearing fans. An Android phone vibrates in sync with live music
(kick, snare, bass, vocals as separate layers) and shows live captions. Built at HACKSTAGE 2026
(24h hackathon, Bucharest). Challenge: Live & Festivals.

## Hard constraints

- **Demo target: Android + Chrome.** Native app shells in `native/` (Capacitor + the feel-haptics plugin, see `native/README.md`): iOS via Core Haptics, Android via a foreground service so it vibrates with the screen locked. Both load the live Pages site.
- **Hosting: GitHub Pages.** The app is 100% static: HTML/CSS/vanilla JS (ES modules), no backend, no build step
  unless clearly needed. Must work over HTTPS (mic access requires it).
- **Heavy AI runs offline** in the Python pipeline on a laptop. The phone only loads precomputed JSON.
- **Never commit audio files** (`*.mp3`, `*.wav`, `*.flac`) — the repo is public and the songs are copyrighted.
  Keep them in `pipeline/input/` and `pipeline/stems/`, both gitignored.
- Hackathon rule: all project code is written during the event. Keep things simple and demo-first.

## Architecture

```
pipeline/ (Python, laptop)                         app/ (static, GitHub Pages, Android Chrome)
song.mp3 → split.py (Demucs) → score.py  ──────►   songs/<id>/score.json + lyrics.lrc
                                                   → sync (tap or mic) → haptic engine + captions
```

## Repo layout

```
pipeline/
  requirements.txt     demucs, librosa, numpy, soundfile, scipy
  split.py             Demucs htdemucs → stems; drums → kick (low-pass) + snare (high-pass)
  score.py             stems → score.json
  input/  stems/       gitignored
app/
  index.html           song picker, big Start button, layer toggles, captions, visual pulse
  haptics.js           PWM haptic engine
  sync.js              tap-to-sync + mic sync
  captions.js          LRC lyrics + Web Speech API live captions
  songs/<id>/score.json, lyrics.lrc
  stages.json          official lineup: the old [{stage, song}] list, or a lineup the portal exported
  lineup.js            What's on: lineup source (share link > portal publish > stages.json) and what plays now
organizer/             organizer portal (desktop first, no backend: localStorage)
  portal.js            lineup editor: stages → concerts (artist, start HH:MM:SS) → set lists; publish/export
  generator.js         haptic generator in the browser: audio file → score.json (pipeline recipe on
                       filtered bands of the mix, no Demucs; ids "gen-…", kept in localStorage)
  sim.js               simulator: lanes + overview, pulse, synth "hear the haptics", Android vibration
.github/workflows/pages.yml   deploy index.html, app/, organizer/, download/ to GitHub Pages
```

## Lineup (organizer portal → app)

Published lineup (localStorage `fts-lineup`, share link `app/?lineup=<deflate+base64url>`, or `app/stages.json`):
`{ v, event: {name, date "YYYY-MM-DD"}, stages: [{ name, concerts: [{ artist, start "HH:MM:SS",
setlist: [{id, title, artist, bpm, duration}] }] }] }`. The app plays, per stage, the song that is on
now (start + earlier songs' durations), joins it mid-song, and continues through the set list.
Generated scores (`gen-…`) live in localStorage `fts-gen-scores` of the browser that made them only.

## score.json format (the contract between pipeline and app)

```json
{
  "id": "demo-track",
  "title": "Song title",
  "duration": 184.2,
  "bpm": 126,
  "drops": [62.4, 140.8],
  "layers": {
    "kick":   [{ "t": 0.48, "ms": 70, "i": 1.0 }],
    "snare":  [{ "t": 0.95, "ms": 25, "i": 0.8 }],
    "bass":   [{ "t": 0.00, "ms": 50, "i": 0.6 }],
    "vocals": [{ "t": 12.10, "ms": 50, "i": 0.3 }]
  },
  "envelope": { "hz": 100, "values": [0.0, 0.12] }
}
```

- `t` = seconds from song start, `ms` = duration, `i` = intensity 0–1.
- kick/snare = locked to a constant-tempo beat grid fitted to the kick stem (tempo + phase search),
  each hit snapped to the real attack (±40 ms). kick = beats where the kick stem plays;
  snare = beats with snare body (150–400 Hz, just after the beat) AND crack (1–5 kHz) in the drum stem.
  A plain high-pass "snare" picks up hi-hats; plain onset detection drops beats.
  Kick = 80 ms, i 0.75–1.0 (always the strongest, clearest tap).
- bass/vocals = sparse soft pulses on note / phrase starts (onsets), not continuous RMS frames:
  a continuous buzz (active ~90 % of the song) drowned the beat and felt random on a phone.
  None may start within 60 ms after a kick/snare (removed in the pipeline, ducked again in the app).
- `drops` = `--drops`, else `pipeline/overrides/<song-id>.json` `{"drops": [...]}`, else auto-detected
  energy jumps (never in the first 20 s: the beat coming in is not a drop). Always snapped to the
  nearest grid kick so the long hit lands on the beat. Check drops by ear / stem levels, not by
  empty LRC lines.
- Trap / hip-hop (808 = the kick, drum stem has no low end, triplet hats fool the tempo guess):
  set `"bpm"`, `"grid_from": "mix"` and `"kick_from": "bass"` in the song's override file; the kick
  layer is then the 808 attacks on an eighth-note grid. See `pipeline/overrides/femei-in-parlament.json`.
- `envelope` = onset-strength envelope of the full mix at 100 Hz, normalised; used for mic sync.
  Must be computed the SAME way in Python and JS (same frame size, same normalisation).

## Haptic engine rules (haptics.js)

- Android `navigator.vibrate` is on/off only → fake intensity with PWM: on-time ≈ `i * slot`.
  Strength presets (user-selectable): Fine 20 ms slot / 4 ms min, Normal 40 / 16 (default),
  Strong 60 / 35. Real phone motors can't render 4 ms pulses.
- Chrome truncates `vibrate()` patterns longer than 99 entries → cap and rebuild before it ends.
- `navigator.vibrate()` replaces the previous pattern → schedule in rolling windows of ~1.5 s,
  rebuilt slightly before each window ends, based on the current song position.
- Vibration needs a user gesture first → everything starts from the Start button.
- Layer priority when events overlap: kick > snare > bass > vocals. Bass/vocals are ducked for
  60 ms after each kick/snare start. Default layers: Kick + Snare on, Bass + Vocals opt-in.
  Target: motor on ≤ 30 % of the time even with all layers on.
- Before a drop: build-up pulses accelerating over ~4 s, then one long hit on the drop.
- Use the Wake Lock API so the screen never sleeps during playback.
- Always mirror haptics with a visual pulse on screen (useful on stage and for debugging).

## Sync (sync.js)

1. **Tap sync (must-have, build first):** user taps Start when the song starts; position = elapsed time.
   Plus ±100 ms nudge buttons.
2. **Mic sync (stretch):** `getUserMedia` → Web Audio → compute onset envelope for ~5 s →
   cross-correlate against `envelope.values` → song position. Re-check periodically to correct drift.

## Captions (captions.js)

- Synced lyrics from `lyrics.lrc`, driven by the same song position.
- Live speech between songs: Chrome Web Speech API (`webkitSpeechRecognition`), continuous, interim results.
- Live mode (auto): mic → kick hits + "music" detection (evenly spaced hits OR periodic onsets,
  see `app/live.js`); no music + speech-like loudness dips → hand the mic to captions. Never trust a
  frequency-band ratio to tell voice from music. Tune with real songs through a 120 Hz high-pass
  (phone mic), not synthetic beats: the kick is usually quieter than vocals and synths there.

## Build order (test each step on a real Android phone before moving on)

1. `pipeline/split.py` + `pipeline/score.py` → valid score.json for one song.
2. `haptics.js` plays score.json with tap sync → **minimum working demo**.
3. UI: layer toggles, visual pulse, drop build-up.
4. Captions (LRC first, then Web Speech).
5. GitHub Pages deploy.
6. Mic sync (stretch goal).

## Conventions

- Vanilla JS, no frameworks unless asked. Small modules, no dependencies in app/.
- Keep a `?debug=1` mode that shows current song position, active layers and the next scheduled pattern.
- Dark UI, huge touch targets, readable captions (min 24 px), works one-handed.
