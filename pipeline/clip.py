"""Cut a short demo clip (e.g. the best 30 s) out of an already-processed song.

Usage:  .venv/bin/python pipeline/clip.py <song-id> <clip-id> <start-s> <duration-s> [--title T] [--replace]
Reads   app/songs/<song-id>/score.json + lyrics.lrc, pipeline/input/<song-id>.mp3
Writes  app/songs/<clip-id>/score.json + lyrics.lrc  (times shifted so the clip starts at 0)
        pipeline/input/<clip-id>.mp3                  (the matching audio: local only, gitignored)
        app/songs/index.json                          (--replace: the clip takes the full song's place)

The score is cut, not recomputed, so its timings stay exactly as verified on the full song, and the
audio clip starts on the same sample as the score.
"""
import argparse
import json
import re
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parent
APP_SONGS = ROOT.parent / "app" / "songs"
FADE_OUT_S = 1.5   # audio only; the start is cut hard so tapping Start lines up with the first sound


def cut_score(score, start, end, clip_id, title):
    layers = {name: [{**e, "t": round(e["t"] - start, 3)} for e in events if start <= e["t"] < end]
              for name, events in score["layers"].items()}
    env = score.get("envelope", {"hz": 100, "values": []})
    hz = env["hz"]
    return {
        "id": clip_id,
        "title": title,
        "duration": round(end - start, 2),
        "bpm": score["bpm"],
        "drops": [round(d - start, 3) for d in score["drops"] if start <= d < end],
        "layers": layers,
        "envelope": {"hz": hz, "values": env["values"][int(start * hz):int(end * hz)]},
        "source": {"id": score["id"], "start": start},
    }


def cut_lrc(text, start, end, title):
    stamp = re.compile(r"^\[(\d+):(\d+(?:\.\d+)?)\](.*)$")
    tags, lines, before = [], [], None
    for raw in text.splitlines():
        m = stamp.match(raw.strip())
        if not m:
            if re.match(r"^\[(ar|al|by):", raw):
                tags.append(raw.strip())
            continue
        t = int(m.group(1)) * 60 + float(m.group(2))
        if t < start:
            before = m.group(3)           # line still on screen when the clip starts
        elif t < end:
            lines.append((t - start, m.group(3)))
    # Carry it over only if it would stay readable (>1 s); otherwise it just flashes.
    if before is not None and before.strip() and (not lines or lines[0][0] > 1.0):
        lines.insert(0, (0.0, before))
    fmt = lambda t: f"[{int(t // 60):02d}:{t % 60:05.2f}]"
    return "\n".join([f"[ti:{title}]", *tags, *(fmt(t) + w for t, w in lines)]) + "\n"


def cut_audio(src, dst, start, end):
    info = sf.info(str(src))
    sr = info.samplerate
    y, _ = sf.read(str(src), start=int(start * sr), stop=int(end * sr), dtype="float32", always_2d=True)
    n = int(FADE_OUT_S * sr)
    if 0 < n < len(y):
        y[-n:] *= np.linspace(1, 0, n, dtype=np.float32)[:, None]
    sf.write(str(dst), y, sr, format="MP3")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("song_id")
    ap.add_argument("clip_id")
    ap.add_argument("start", type=float)
    ap.add_argument("duration", type=float)
    ap.add_argument("--title")
    ap.add_argument("--replace", action="store_true", help="list the clip instead of the full song")
    args = ap.parse_args()

    src_dir = APP_SONGS / args.song_id
    score = json.loads((src_dir / "score.json").read_text())
    start, end = args.start, min(args.start + args.duration, score["duration"])
    title = args.title or f"{score['title']} ({round(end - start)} s)"

    out = APP_SONGS / args.clip_id
    out.mkdir(parents=True, exist_ok=True)
    clip = cut_score(score, start, end, args.clip_id, title)
    (out / "score.json").write_text(json.dumps(clip, separators=(",", ":")))
    if (src_dir / "lyrics.lrc").exists():
        (out / "lyrics.lrc").write_text(cut_lrc((src_dir / "lyrics.lrc").read_text(encoding="utf-8"), start, end, title), encoding="utf-8")

    audio = next((ROOT / "input" / f"{args.song_id}.{e}" for e in ("mp3", "wav", "flac")
                  if (ROOT / "input" / f"{args.song_id}.{e}").exists()), None)
    if audio:
        cut_audio(audio, ROOT / "input" / f"{args.clip_id}.mp3", start, end)

    index_path = APP_SONGS / "index.json"
    songs = json.loads(index_path.read_text())
    # Artist: the song's LRC [ar:] tag, else its index entry, else the clip's existing entry
    # (after --replace the full song is no longer listed, so re-cutting must not blank it).
    lrc = (src_dir / "lyrics.lrc").read_text(encoding="utf-8") if (src_dir / "lyrics.lrc").exists() else ""
    tag = re.search(r"^\[ar:(.+?)\]\s*$", lrc, re.M)
    known = {s["id"]: s.get("artist", "") for s in songs}
    artist = (tag.group(1).strip() if tag else "") or known.get(args.song_id) or known.get(args.clip_id, "")
    entry = {"id": args.clip_id, "title": title, "artist": artist, "bpm": round(clip["bpm"])}
    # Keep the list order: take the clip's old slot, else the full song's, else the top.
    ids = [s["id"] for s in songs]
    pos = ids.index(args.clip_id) if args.clip_id in ids else ids.index(args.song_id) if args.song_id in ids else 0
    songs = [s for s in songs if s["id"] != args.clip_id and not (args.replace and s["id"] == args.song_id)]
    songs.insert(min(pos, len(songs)), entry)
    index_path.write_text(json.dumps(songs, indent=2, ensure_ascii=False) + "\n")

    L = clip["layers"]
    print(f"wrote {out}/score.json: {clip['duration']} s from {start} s, drops {clip['drops']}, "
          f"kick {len(L['kick'])} snare {len(L['snare'])} bass {len(L['bass'])} vocals {len(L['vocals'])}")
    if audio:
        print(f"wrote {ROOT / 'input' / (args.clip_id + '.mp3')} (local only)")


if __name__ == "__main__":
    main()
