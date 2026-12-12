"""Generate a synthetic score.json (no audio needed) for testing the app's haptics.

Usage: python3 pipeline/make_demo_score.py [out_path]
Matches the score.json contract in docs/CLAUDE.md. Pure stdlib.
"""
import json
import math
import sys

BPM = 126
DURATION = 60.0
DROP = 30.0
BEAT = 60 / BPM
ENV_HZ = 100


def r(x, n=3):
    return round(x, n)


def main(out):
    kick, snare, bass, vocals = [], [], [], []
    beat = 0
    t = 0.0
    while t < DURATION - BEAT:
        # Quiet intro (0-8 s): kick only. Break before the drop (22-26 s): no drums.
        in_break = 22.0 <= t < 26.0
        post_drop = t >= DROP
        if not in_break:
            kick.append({"t": r(t), "ms": 70, "i": 1.0 if post_drop else 0.85})
            if t >= 8.0 and beat % 2 == 1:
                snare.append({"t": r(t), "ms": 25, "i": 0.8})
        # Bass: 50 ms RMS frames on the off-beats, a bit louder after the drop.
        if t >= 8.0 and not in_break:
            for k in range(4):
                ft = t + BEAT / 2 + k * 0.05
                level = (0.7 if post_drop else 0.5) * (1 - k * 0.2)
                if level >= 0.1:
                    bass.append({"t": r(ft), "ms": 50, "i": r(level, 2)})
        beat += 1
        t = beat * BEAT

    # Vocals: soft envelope following the lyric lines.
    for start, length in [(2, 3), (6, 3.5), (10, 3.5), (14, 3.5), (34, 3), (38, 3.5), (42, 3.5)]:
        for k in range(int(length / 0.05)):
            ft = start + k * 0.05
            level = 0.35 * math.sin(math.pi * k * 0.05 / length)
            if level >= 0.1:
                vocals.append({"t": r(ft), "ms": 50, "i": r(level, 2)})

    # Onset-strength envelope stand-in: decaying spikes on every kick/snare.
    n = int(DURATION * ENV_HZ)
    env = [0.0] * n
    for e in kick + snare:
        idx = int(e["t"] * ENV_HZ)
        for d in range(8):
            if idx + d < n:
                env[idx + d] = max(env[idx + d], e["i"] * math.exp(-d / 2))
    peak = max(env) or 1
    env = [r(v / peak, 2) for v in env]

    score = {
        "id": "demo-beat",
        "title": "Demo beat",
        "duration": DURATION,
        "bpm": BPM,
        "drops": [DROP],
        "layers": {"kick": kick, "snare": snare, "bass": bass, "vocals": vocals},
        "envelope": {"hz": ENV_HZ, "values": env},
    }
    with open(out, "w") as f:
        json.dump(score, f, separators=(",", ":"))
    print(f"wrote {out}: {len(kick)} kick, {len(snare)} snare, {len(bass)} bass, {len(vocals)} vocals")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "app/songs/demo-beat/score.json")
