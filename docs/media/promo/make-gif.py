"""Assembles the PNG frames from render-frames.js into the README GIF.
Usage: python make-gif.py <framesDir> <out.gif> [fps] [width]
One palette for the whole GIF (built from sample frames), so colours don't
shift between frames; unchanged frames are merged into longer ones."""
import glob, sys
from PIL import Image, ImageChops

frames_dir, out = sys.argv[1], sys.argv[2]
fps = int(sys.argv[3]) if len(sys.argv) > 3 else 25
width = int(sys.argv[4]) if len(sys.argv) > 4 else 960

files = sorted(glob.glob(f"{frames_dir}/f*.png"))
def load(f):
    im = Image.open(f).convert("RGB")
    return im.resize((width, round(im.height * width / im.width)), Image.LANCZOS)

frames = [load(f) for f in files]
# Palette from a strip of evenly spaced frames
samples = frames[:: max(1, len(frames) // 12)]
strip = Image.new("RGB", (width, samples[0].height * len(samples)))
for i, s in enumerate(samples):
    strip.paste(s, (0, i * s.height))
palette = strip.quantize(colors=255, method=Image.MEDIANCUT, dither=Image.NONE)

out_frames, durations = [], []
step = round(1000 / fps)
for im in frames:
    q = im.quantize(palette=palette, dither=Image.NONE)
    if out_frames and ImageChops.difference(q.convert("RGB"), out_frames[-1].convert("RGB")).getbbox() is None:
        durations[-1] += step
        continue
    out_frames.append(q)
    durations.append(step)

out_frames[0].save(out, save_all=True, append_images=out_frames[1:], duration=durations, loop=0, optimize=True, disposal=1)
print(f"{len(out_frames)} distinct frames, {sum(durations)/1000:.1f}s -> {out}")
