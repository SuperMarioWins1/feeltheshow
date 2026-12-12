"""Turn stems into app/songs/<song-id>/score.json (the pipeline → app contract, see docs/CLAUDE.md).

Usage:  .venv/bin/python pipeline/score.py <song-id> [--title T] [--artist A] [--drops 62.4,140.8]
Drops:  --drops, else pipeline/overrides/<song-id>.json {"drops": [...]}, else auto-detected (not in the first 20 s).
Per-song overrides (pipeline/overrides/<song-id>.json), all optional:
        "drops": [s, ...]     hand-checked drop times
        "bpm": 100            tempo hint for the beat grid (searched within ±2 %)
        "grid_from": "mix"    fit the grid to the full mix instead of the kick stem
        "kick_from": "bass"   trap / hip-hop: the felt kick is the 808 in the bass stem, not on every beat
Reads   pipeline/stems/<song-id>/*.wav (from split.py) and pipeline/input/<song-id>.mp3
Writes  app/songs/<song-id>/score.json and adds/updates the song in app/songs/index.json.
Title/artist default to the [ti:]/[ar:] tags of app/songs/<song-id>/lyrics.lrc.
"""
import argparse
import json
import re
from pathlib import Path

import librosa
import numpy as np

ROOT = Path(__file__).resolve().parent
APP_SONGS = ROOT.parent / "app" / "songs"

SR = 22050
HOP = 128                 # onset analysis hop (~5.8 ms: ±3 ms timing)
KICK_MS, SNARE_MS, BASS_MS, VOCAL_MS = 80, 40, 60, 50
DUCK_S = 0.06            # no bass/vocal pulse may start this soon after a kick/snare: the hit must stay clean
DROP_MIN_S = 20          # the beat coming in at the start of a song is not a drop
SNAP_S = 0.04             # a grid beat snaps to the real attack within ±40 ms
PRESENT = 0.3             # an instrument "plays" on a beat if its level ≥ 30 % of its loud level (p95)

# Mic-sync envelope. MUST be computed identically in the app (sync.js):
#   mono mix → resample to 24 kHz → frames of 1024 samples (Hann), hop 240 (= 100 Hz)
#   → magnitude spectrum, bins 0..8 kHz → log1p(100 * mag)
#   → positive spectral flux (sum of increases vs previous frame)
#   → divide by the 99th percentile, clip to [0, 1].
ENV_SR, ENV_N, ENV_HOP, ENV_MAX_HZ = 24000, 1024, 240, 8000


def load_mono(path, sr=SR):
    y, _ = librosa.load(str(path), sr=sr, mono=True)
    return y


def norm(x, pct=99):
    ref = np.percentile(x, pct) if len(x) else 0
    return np.clip(x / ref, 0, 1) if ref > 0 else np.zeros_like(x)


def onsets(y, ms, min_gap_s, keep_ratio, i_lo, i_hi):
    """Sparse pulses on note/phrase starts; intensity mapped into [i_lo, i_hi]. Weak onsets dropped."""
    env = librosa.onset.onset_strength(y=y, sr=SR, hop_length=HOP)
    frames = librosa.onset.onset_detect(onset_envelope=env, sr=SR, hop_length=HOP,
                                        wait=int(min_gap_s * SR / HOP), backtrack=False)
    if not len(frames):
        return []
    strength = env[frames] / np.percentile(env[frames], 95)
    times = librosa.frames_to_time(frames, sr=SR, hop_length=HOP)
    return [{"t": round(float(t), 3), "ms": ms, "i": round(float(i_lo + (i_hi - i_lo) * min(1.0, s)), 2)}
            for t, s in zip(times, strength) if s >= keep_ratio]


def beat_grid(kick, duration, bpm=None):
    """Constant-tempo beat grid fitted to the kick stem (pop/dance tracks are on a fixed grid).

    Tempo starts from the median gap between strong kick onsets, then tempo and phase are searched
    to maximise kick onset strength on the grid. Returns (beat times, bpm, share of strong kick
    onsets within ±40 ms of the grid — the fit quality).
    """
    env = librosa.onset.onset_strength(y=kick, sr=SR, hop_length=HOP)
    fps = SR / HOP
    on = librosa.onset.onset_detect(onset_envelope=env, sr=SR, hop_length=HOP, units="time")
    strong = on[env[np.round(on * fps).astype(int)] >= np.percentile(env, 99) * 0.3]
    gaps = np.diff(strong)
    gaps = gaps[(gaps > 0.3) & (gaps < 1.0)]
    p0 = 60 / bpm if bpm else float(np.median(gaps))
    best = (-1, p0, 0.0)
    for period in np.arange(p0 * 0.98, p0 * 1.02, 0.00005):
        n = np.arange(0, duration / period)
        for phase in np.arange(0, period, 1 / fps):
            idx = np.round((phase + n * period) * fps).astype(int)
            score = env[idx[idx < len(env)]].sum()
            if score > best[0]:
                best = (score, period, phase)
    _, period, phase = best
    beats = phase + np.arange(0, (duration - phase) / period) * period
    fit = float(np.mean([np.min(np.abs(beats - t)) < SNAP_S for t in strong])) if len(strong) else 0.0
    return beats, 60 / period, fit


def kicks_from_808(bass, beats):
    """Kick layer for trap / hip-hop: 808 attacks in the bass stem, on an eighth-note grid.

    The 808 doubles as the kick there and only plays on some steps (e.g. 1, 2-and, 3-and), and the
    drum stem has almost no low end, so the normal "kick on every beat" rule finds next to nothing.
    Attack strength (not level: an 808 sustains) decides which steps hit.
    """
    env = librosa.onset.onset_strength(y=band(bass, 30, 150), sr=SR, hop_length=HOP)
    fps = SR / HOP
    half = float(np.median(np.diff(beats))) / 2
    steps = np.sort(np.concatenate([beats, beats + half]))
    steps = steps[np.round(steps * fps) < len(env) - 3]
    attack = np.array([env[max(0, int(round(t * fps)) - 2):int(round(t * fps)) + 3].max() for t in steps])
    ref = np.percentile(attack, 95)
    on = attack >= 0.2 * ref
    kt = snap(steps[on], env, np.percentile(env, 99))
    kl = np.clip(attack[on] / ref, 0, 1)
    return [{"t": round(float(t), 3), "ms": KICK_MS, "i": round(0.75 + 0.25 * float(l), 2)} for t, l in zip(kt, kl)]


def snap(times, env, ref):
    """Move each grid time to the strongest onset within ±SNAP_S, if it is a real attack."""
    fps = SR / HOP
    out = []
    for t in times:
        a, b = int((t - SNAP_S) * fps), int((t + SNAP_S) * fps) + 1
        seg = env[max(0, a):b]
        k = int(np.argmax(seg)) if len(seg) else 0
        out.append((max(0, a) + k) / fps if len(seg) and seg[k] >= 0.3 * ref else t)
    return np.array(out)


def window_rms(y, times, a, b):
    out = np.zeros(len(times))
    for k, t in enumerate(times):
        seg = y[max(0, int((t + a) * SR)):max(0, int((t + b) * SR))]
        out[k] = np.sqrt(np.mean(seg ** 2)) if len(seg) else 0
    return out


def band(y, lo, hi):
    from scipy.signal import butter, sosfiltfilt
    return sosfiltfilt(butter(4, [lo, hi], btype="band", fs=SR, output="sos"), y)


def grid_layers(kick, drums, beats):
    """Kick and snare locked to the beat grid.

    kick:  every beat where the kick stem actually plays (no dropouts, nothing in breaks).
    snare: beats with both snare body (150–400 Hz) and crack (1–5 kHz) in the drum stem. Hi-hats have
           no body and sit on off-beats, which is what a plain high-pass "snare" picked up before.
    """
    kick_level = window_rms(kick, beats, -0.01, 0.07)
    kick_env = librosa.onset.onset_strength(y=kick, sr=SR, hop_length=HOP)
    on = kick_level >= PRESENT * np.percentile(kick_level, 95)
    kt = snap(beats[on], kick_env, np.percentile(kick_env, 99))
    kl = kick_level[on] / np.percentile(kick_level, 95)
    kicks = [{"t": round(float(t), 3), "ms": KICK_MS, "i": round(0.75 + 0.25 * float(np.clip(l, 0, 1)), 2)} for t, l in zip(kt, kl)]

    # Measured just after the beat: right on it, the kick's own 150–400 Hz harmonics leak in.
    body = window_rms(band(drums, 150, 400), beats, 0.01, 0.10)
    crack_y = band(drums, 1000, 5000)
    crack = window_rms(crack_y, beats, 0.0, 0.06)
    crack_env = librosa.onset.onset_strength(y=crack_y, sr=SR, hop_length=HOP)
    on = (body >= PRESENT * np.percentile(body, 95)) & (crack >= PRESENT * np.percentile(crack, 95))
    st = snap(beats[on], crack_env, np.percentile(crack_env, 99))
    sl = body[on] / np.percentile(body, 95)
    snares = [{"t": round(float(t), 3), "ms": SNARE_MS, "i": round(float(np.clip(l, 0.6, 0.9)), 2)} for t, l in zip(st, sl)]
    return kicks, snares


def envelope(y_mix):
    y = librosa.resample(y_mix, orig_sr=SR, target_sr=ENV_SR)
    win = np.hanning(ENV_N).astype(np.float32)
    n_frames = 1 + max(0, (len(y) - ENV_N) // ENV_HOP)
    max_bin = int(ENV_MAX_HZ * ENV_N / ENV_SR)
    prev = None
    flux = np.zeros(n_frames, dtype=np.float32)
    for k in range(n_frames):
        seg = y[k * ENV_HOP:k * ENV_HOP + ENV_N] * win
        mag = np.log1p(100 * np.abs(np.fft.rfft(seg))[:max_bin + 1])
        if prev is not None:
            flux[k] = np.maximum(mag - prev, 0).sum()
        prev = mag
    return [round(float(v), 3) for v in norm(flux)]


def detect_drops(y_mix, kick, duration, max_drops=3):
    """Energy jump after a build-up/break: loud + kick-dense next 4 s vs quieter, kick-sparse previous 4 s."""
    hop = int(SR * 0.5)
    rms = librosa.feature.rms(y=y_mix, frame_length=hop * 2, hop_length=hop)[0]
    t_rms = np.arange(len(rms)) * 0.5
    kick_t = np.array([e["t"] for e in kick])
    loud = np.percentile(rms, 60)
    cands = []
    for k in range(8, len(rms) - 8):
        before, after = rms[k - 8:k].mean(), rms[k:k + 8].mean()
        t = t_rms[k]
        kb = ((kick_t >= t - 4) & (kick_t < t)).sum()
        ka = ((kick_t >= t) & (kick_t < t + 4)).sum()
        if after < loud or t < DROP_MIN_S or t > duration - 8:
            continue
        score = (after / (before + 1e-6)) * ((ka + 1) / (kb + 1))
        cands.append((score, t))
    cands.sort(reverse=True)
    picked = []
    for score, t in cands:
        if score < 2.0:
            break
        if all(abs(t - p) > 20 for p in picked):
            picked.append(t)
        if len(picked) == max_drops:
            break
    # Snap each drop to the nearest kick so the long hit lands on the beat.
    snapped = []
    for t in sorted(picked):
        near = kick_t[np.abs(kick_t - t) < 1.0] if len(kick_t) else []
        snapped.append(round(float(near[np.argmin(np.abs(near - t))]) if len(near) else t, 2))
    return snapped


def lrc_tags(song_id):
    p = APP_SONGS / song_id / "lyrics.lrc"
    tags = {}
    if p.exists():
        for m in re.finditer(r"^\[(ti|ar):(.+?)\]\s*$", p.read_text(encoding="utf-8"), re.M):
            tags[m.group(1)] = m.group(2).strip()
    return tags


def update_index(song_id, title, artist, bpm):
    p = APP_SONGS / "index.json"
    songs = json.loads(p.read_text()) if p.exists() else []
    entry = {"id": song_id, "title": title, "artist": artist, "bpm": round(bpm)}
    songs = [s for s in songs if s["id"] != song_id]
    songs.insert(0, entry)
    p.write_text(json.dumps(songs, indent=2, ensure_ascii=False) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("song_id")
    ap.add_argument("--title")
    ap.add_argument("--artist")
    ap.add_argument("--drops", help="comma-separated seconds; overrides auto-detection")
    args = ap.parse_args()

    sid = args.song_id
    stems = ROOT / "stems" / sid
    src = next((ROOT / "input" / f"{sid}.{e}" for e in ("mp3", "wav", "flac")
                if (ROOT / "input" / f"{sid}.{e}").exists()), None)
    if not stems.exists() or src is None:
        raise SystemExit(f"Need pipeline/input/{sid}.mp3 and pipeline/stems/{sid}/ (run split.py first)")

    print("Loading audio ...")
    mix = load_mono(src)
    duration = round(len(mix) / SR, 2)

    override = ROOT / "overrides" / f"{sid}.json"
    opts = json.loads(override.read_text()) if override.exists() else {}
    if opts:
        print(f"  overrides: {', '.join(k for k in opts if not k.startswith('_'))}")

    print("Beat grid ...")
    kick_y = load_mono(stems / "kick.wav")
    beats, bpm, fit = beat_grid(mix if opts.get("grid_from") == "mix" else kick_y, duration, opts.get("bpm"))
    print(f"  {bpm:.2f} BPM, {fit * 100:.0f}% of strong kick onsets on the grid")
    if fit < 0.6:
        print("  WARNING: weak grid fit (tempo changes or no steady kick?); check the result")
    print("Kick / snare on the grid ...")
    kick, snare = grid_layers(kick_y, load_mono(stems / "drums.wav"), beats)
    if opts.get("kick_from") == "bass":
        kick = kicks_from_808(load_mono(stems / "bass.wav"), beats)
    print("Bass notes / vocal phrases ...")
    # Sparse soft pulses on note starts: a continuous level buzz drowned the beat.
    bass = onsets(load_mono(stems / "bass.wav"), BASS_MS, min_gap_s=0.15, keep_ratio=0.35, i_lo=0.35, i_hi=0.6)
    vocals = onsets(load_mono(stems / "vocals.wav"), VOCAL_MS, min_gap_s=0.3, keep_ratio=0.5, i_lo=0.25, i_hi=0.4)
    bpm = round(bpm, 2)
    hits = np.sort([e["t"] for e in kick + snare])

    def duck(events):
        t = np.array([e["t"] for e in events])
        i = np.searchsorted(hits, t, side="right") - 1
        near = (i >= 0) & (t - hits[np.clip(i, 0, None)] < DUCK_S)
        return [e for e, n in zip(events, near) if not n]
    bass, vocals = duck(bass), duck(vocals)
    if args.drops:
        drops = [float(x) for x in args.drops.split(",")]
    elif "drops" in opts:
        drops = [float(x) for x in opts["drops"]]
        print(f"  drops from {override.relative_to(ROOT.parent)}")
    else:
        drops = detect_drops(mix, kick, duration)
    # The drop's long hit must land exactly on a kick: snap each drop to the nearest grid kick.
    kick_t = np.array([e["t"] for e in kick])
    if len(kick_t):
        drops = [float(kick_t[np.argmin(np.abs(kick_t - d))]) if np.min(np.abs(kick_t - d)) < 0.5 else d for d in drops]
    drops = [round(d, 3) for d in drops]
    print("Mic-sync envelope ...")
    env = envelope(mix)

    tags = lrc_tags(sid)
    title = args.title or tags.get("ti") or sid
    artist = args.artist or tags.get("ar") or ""

    score = {
        "id": sid,
        "title": title,
        "duration": duration,
        "bpm": bpm,
        "drops": drops,
        "layers": {"kick": kick, "snare": snare, "bass": bass, "vocals": vocals},
        "envelope": {"hz": ENV_SR // ENV_HOP, "values": env},
    }
    out = APP_SONGS / sid / "score.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(score, separators=(",", ":")))
    update_index(sid, title, artist, bpm)

    print(f"wrote {out} ({out.stat().st_size // 1024} KB)")
    print(f"  duration {duration}s  bpm {bpm}  drops {drops}")
    print(f"  kick {len(kick)}  snare {len(snare)}  bass {len(bass)}  vocals {len(vocals)}  envelope {len(env)}")


if __name__ == "__main__":
    main()
