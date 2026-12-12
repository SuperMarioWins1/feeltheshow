"""Split a song into stems with Demucs (htdemucs), then split drums into kick + snare.

Usage:  .venv/bin/python pipeline/split.py <song-id>
Reads   pipeline/input/<song-id>.mp3  (or .wav/.flac)
Writes  pipeline/stems/<song-id>/{drums,bass,other,vocals,kick,snare}.wav

Audio is decoded with soundfile (no ffmpeg needed) and Demucs is called through its Python API.
Both folders are gitignored: never commit audio.
"""
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
from scipy.signal import butter, sosfiltfilt

ROOT = Path(__file__).resolve().parent
KICK_LOWPASS_HZ = 150    # kick fundamental + body
SNARE_HIGHPASS_HZ = 1200  # snare crack (hi-hats leak in too; score.py filters weak onsets)


def find_input(song_id):
    for ext in ("mp3", "wav", "flac"):
        p = ROOT / "input" / f"{song_id}.{ext}"
        if p.exists():
            return p
    sys.exit(f"No audio for '{song_id}' in {ROOT / 'input'} (expected .mp3/.wav/.flac)")


def load_audio(path, target_sr):
    wav, sr = sf.read(str(path), dtype="float32", always_2d=True)  # (frames, channels)
    wav = wav.T
    if wav.shape[0] == 1:
        wav = np.repeat(wav, 2, axis=0)
    wav = wav[:2]
    if sr != target_sr:
        import librosa
        wav = librosa.resample(wav, orig_sr=sr, target_sr=target_sr)
    return torch.from_numpy(np.ascontiguousarray(wav))


def pick_device():
    if torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


def separate(wav, model, device):
    from demucs.apply import apply_model
    # Same normalisation as the demucs CLI.
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std()
    x = (wav - mean) / (std + 1e-8)
    with torch.no_grad():
        try:
            out = apply_model(model, x[None], device=device, split=True, overlap=0.25, progress=True)[0]
        except Exception as err:  # some ops are missing on MPS for older torch builds
            if device == "cpu":
                raise
            print(f"{device} failed ({err}); retrying on cpu")
            out = apply_model(model, x[None], device="cpu", split=True, overlap=0.25, progress=True)[0]
    out = out * std + mean
    return {name: out[k].cpu().numpy() for k, name in enumerate(model.sources)}


def filt(wav, sr, kind, hz):
    sos = butter(4, hz, btype=kind, fs=sr, output="sos")
    return sosfiltfilt(sos, wav, axis=-1).astype(np.float32)


def main(song_id):
    from demucs.pretrained import get_model

    src = find_input(song_id)
    out_dir = ROOT / "stems" / song_id
    out_dir.mkdir(parents=True, exist_ok=True)

    model = get_model("htdemucs")
    model.eval()
    sr = model.samplerate
    device = pick_device()
    print(f"Separating {src.name} on {device} ...")
    stems = separate(load_audio(src, sr), model, device)

    stems["kick"] = filt(stems["drums"], sr, "lowpass", KICK_LOWPASS_HZ)
    stems["snare"] = filt(stems["drums"], sr, "highpass", SNARE_HIGHPASS_HZ)

    for name, wav in stems.items():
        sf.write(str(out_dir / f"{name}.wav"), wav.T, sr)
        print(f"  wrote {out_dir / (name + '.wav')}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
