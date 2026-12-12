"""Turn stems into app/songs/<song-id>/score.json (the pipeline → app contract, see docs/CLAUDE.md).

Usage:  .venv/bin/python pipeline/score.py <song-id> [--title T] [--artist A] [--drops 62.4,140.8]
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
FRAME_S = 0.05            # bass/vocals RMS frames
MIN_LEVEL = 0.1           # drop quieter frames
KICK_MS, SNARE_MS, FRAME_MS = 70, 25, 50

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


def onsets(y, ms, min_gap_s, keep_ratio):
    """Discrete hits: onset times + intensity from onset strength. Weak onsets (hi-hat bleed etc.) dropped."""
    hop = 256
    env = librosa.onset.onset_strength(y=y, sr=SR, hop_length=hop)
    frames = librosa.onset.onset_detect(onset_envelope=env, sr=SR, hop_length=hop,
                                        wait=int(min_gap_s * SR / hop), backtrack=False)
    if not len(frames):
        return []
    strength = env[frames]
    ref = np.percentile(strength, 95)
    times = librosa.frames_to_time(frames, sr=SR, hop_length=hop)
    out = []
    for t, s in zip(times, strength):
        i = s / ref
        if i >= keep_ratio:
            out.append({"t": round(float(t), 3), "ms": ms, "i": round(float(min(1.0, i)), 2)})
    return out


def frames(y):
    """Continuous layer: RMS in 50 ms frames, normalised, quiet frames dropped."""
    hop = int(round(FRAME_S * SR))
    rms = librosa.feature.rms(y=y, frame_length=hop, hop_length=hop, center=False)[0]
    level = norm(rms)
    return [{"t": round(k * hop / SR, 3), "ms": FRAME_MS, "i": round(float(v), 2)}
            for k, v in enumerate(level) if v >= MIN_LEVEL]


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
        if after < loud or t < 8 or t > duration - 8:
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


def update_index(song_id, title, artist):
    p = APP_SONGS / "index.json"
    songs = json.loads(p.read_text()) if p.exists() else []
    entry = {"id": song_id, "title": title, "artist": artist}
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

    print("Kick / snare onsets ...")
    kick = onsets(load_mono(stems / "kick.wav"), KICK_MS, min_gap_s=0.15, keep_ratio=0.25)
    snare = onsets(load_mono(stems / "snare.wav"), SNARE_MS, min_gap_s=0.12, keep_ratio=0.45)
    print("Bass / vocals envelopes ...")
    bass = frames(load_mono(stems / "bass.wav"))
    vocals = frames(load_mono(stems / "vocals.wav"))

    tempo = librosa.beat.beat_track(y=mix, sr=SR)[0]
    bpm = round(float(np.atleast_1d(tempo)[0]), 1)
    drops = ([round(float(x), 2) for x in args.drops.split(",")] if args.drops
             else detect_drops(mix, kick, duration))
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
    update_index(sid, title, artist)

    print(f"wrote {out} ({out.stat().st_size // 1024} KB)")
    print(f"  duration {duration}s  bpm {bpm}  drops {drops}")
    print(f"  kick {len(kick)}  snare {len(snare)}  bass {len(bass)}  vocals {len(vocals)}  envelope {len(env)}")


if __name__ == "__main__":
    main()
