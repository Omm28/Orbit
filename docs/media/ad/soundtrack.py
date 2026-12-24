"""The ad's soundtrack, synthesised: python docs/media/ad/soundtrack.py out.wav (needs numpy). 120 bpm; cuts fall on beats."""
import sys, wave
import numpy as np

SR, DUR, BEAT = 48000, 66.0, 0.5
SHIFT = 2.0  # added to every time below; it grows where a scene was put in or made longer
N = int(SR * (DUR + 1)); rng = np.random.default_rng(7)
dry, wet = np.zeros((N, 2)), np.zeros((N, 2))
hz = lambda m: 440 * 2 ** ((m - 69) / 12)

def put(sig, at, gain=1.0, pan=0.0, send=0.0):
    i = int((at + SHIFT) * SR); sig = sig[: max(0, N - i)]
    st = np.stack([sig * np.cos((pan + 1) * np.pi / 4), sig * np.sin((pan + 1) * np.pi / 4)], 1) * gain * 1.414
    dry[i:i + len(sig)] += st; wet[i:i + len(sig)] += st * send

def T(d): return np.arange(int(d * SR)) / SR
def env(t, a, d): return np.minimum(1, t / a) * np.exp(-np.maximum(0, t - a) / d)
def smooth(x, hzcut):  # one-pole low-pass, done as an FFT filter
    f = np.fft.rfftfreq(len(x), 1 / SR); return np.fft.irfft(np.fft.rfft(x) / np.sqrt(1 + (f / hzcut) ** 4), len(x))

def kick():
    t = T(.34); return np.sin(2 * np.pi * (47 * t + 13 * (1 - np.exp(-t * 34)) * .34)) * env(t, .002, .11) + rng.normal(size=len(t)) * np.exp(-t * 500) * .2
def hat(d=.03):
    t = T(.12); n = rng.normal(size=len(t)); return (n - smooth(n, 7500)) * env(t, .001, d)
def clap():
    t = T(.3); n = rng.normal(size=len(t)); n = smooth(n, 5200) - smooth(n, 900); return n * (env(t, .001, .07) + .6 * np.where(t > .012, np.exp(-(t - .012) / .012), 0))
def bass(m, d=.42):
    t = T(d); f = hz(m); x = sum(np.sin(2 * np.pi * f * k * t) / k ** 1.7 for k in (1, 2, 3, 4)); return np.tanh(x * 1.2) * env(t, .006, d * .5) * np.minimum(1, (d - t) / .02)
def pluck(m, d=.7):
    t = T(d); f = hz(m); return np.sin(2 * np.pi * f * t + 1.5 * np.exp(-t * 17) * np.sin(4 * np.pi * f * t)) * env(t, .002, .17)
def pad(ms, d):
    t = T(d + .8); a = np.minimum(1, t / .35) * np.minimum(1, np.maximum(0, d + .8 - t) / .8); out = np.zeros(len(t))
    for m in ms:
        for det in (-.05, .05): out += sum(np.sin(2 * np.pi * hz(m + det) * k * t + k * m) / k ** 2 for k in (1, 2, 3, 5))
    return out * a / len(ms)
def click():
    t = T(.09); return np.sin(2 * np.pi * 1900 * t) * env(t, .0005, .006) * .7 + np.sin(2 * np.pi * 240 * t) * env(t, .001, .02)
def bell(m):
    t = T(1.6); f = hz(m); return sum(a * np.sin(2 * np.pi * f * r * t) * np.exp(-t * dd) for a, r, dd in ((1, 1, 3), (.5, 2.76, 5), (.25, 5.4, 9)))
def whoosh(d, up=True):
    t = T(d); n = rng.normal(size=len(t)); lo, hi = smooth(n, 500), smooth(n, 5000); x = t / d if up else 1 - t / d; return (lo * (1 - x) + (hi - lo) * x) * x ** 2.2 * np.minimum(1, (d - t) / .015)
def boom(d=2.2):
    t = T(d); return np.sin(2 * np.pi * (38 * t + 22 * (1 - np.exp(-t * 7)) / 7 * 2)) * env(t, .004, .6)

CH = [([53, 57, 60, 64], 29), ([57, 60, 64, 67], 33), ([48, 55, 60, 64], 24), ([55, 59, 62, 69], 31)]  # Fmaj7 Am7 C G
# One line first: what this is about.
put(boom(1.6), -2, .3); put(pad([45, 52, 57], 1.9), -2, .09, send=.6)
for k in range(5): put(pluck((57, 60, 64, 67, 69)[k]), -1.95 + k * .06, .15, send=.5)
put(bell(76), -1.25, .13, send=.5); put(kick(), -1.25, .3)
# The brief is typed, over a held chord.
put(pad([53, 60, 64], 4), 0, .10, send=.5)
for k in range(30): put(click(), .28 + k * 1.72 / 30 + rng.uniform(-.008, .008), .10 + rng.uniform(0, .04), rng.uniform(-.2, .2))
for k in range(4): put(pluck(64 + (0, 0, 3, 5)[k]), 2.45 + k * .09, .20, send=.4)
put(pad([50, 57, 60], 2.4), 4, .10, send=.5)
for b in (4, 4.5, 5, 5.5): put(kick(), b, .35)
put(click(), 5.75, .8, send=.2); put(whoosh(.7), 5.8, .10)
put(boom(), 6.5, .5); put(bell(76), 7.0, .16, -.2, .5); put(bell(81), 7.75, .20, .2, .5); put(boom(1.4), 7.75, .4)
put(pad([45, 52, 57, 60], 3.6), 6.6, .10, send=.6)
put(kick(), 10, .6); put(pluck(64), 10.3, .2, send=.4); put(kick(), 11, .6); put(pluck(69), 11.45, .28, send=.4); put(whoosh(1.5), 11.5, .26)
put(pad([53, 57, 60], 2.7), 10, .09, send=.5)

def groove(a, b, full=True, lead=True):
    for i in range(int(round((b - a) / BEAT))):
        at = a + i * BEAT; bar = int(at // 2) % 4; notes, root = CH[bar]; beat = i % 4
        put(kick(), at, .72)
        put(hat(), at + .25, .15, .15); put(hat(.012), at + .125, .06, -.25); put(hat(.012), at + .375, .06, -.25)
        if full and beat % 2: put(clap(), at, .24, send=.18)
        for off, g in ((0, .34), (.25, .24), (.375, .20)): put(bass(root + 12, .2 if off else .24), at + off, g)
        if lead:
            for j in range(4): put(pluck(notes[(i * 4 + j * 3) % 4] + (12 if (i + j) % 3 else 24)), at + j * .125, .085 * (1 if j % 2 == 0 else .6), (-.45, .45)[j % 2], .35)
        if beat == 0: put(pad(notes, min(2, b - at)), at, .10, send=.4)

put(boom(), 13, .6); groove(13, 15.5, full=False); groove(15.5, 28.5)
for c in (18.85, 22.75, 26.75): put(click(), c, .5)
put(whoosh(.5), 15.1, .12); put(whoosh(.4), 18.75, .08); put(whoosh(.4), 22.65, .08)
# The click. Everything stops; only a low hum and a pulse are left while it waits for an answer.
put(click(), 28.5, 1.0, send=.3); put(boom(3), 28.55, .85); put(whoosh(.75, False), 28.55, .22)
put(pad([41, 48, 53], 5.2), 29.1, .11, send=.7)
for b in np.arange(30, 33.1, 1.0): put(kick(), b, .26); put(kick(), b + .22, .15)
for k in range(3): put(pluck(65 + k * 4), 29.95 + k * .16, .13, send=.6)
put(bell(72), 32.15, .06, send=.7)
put(click(), 33.2, 1.0, send=.2); put(boom(.9), 33.22, .35); put(whoosh(1), 33.5, .26)
put(boom(), 34.5, .7); groove(34.5, 59)
for k in range(5):
    for m in CH[k % 4][0]: put(pluck(m + 12, .4), 36 + k * .5, .12, send=.3)
    put(click(), 36 + k * .5, .3)
put(whoosh(.5), 38.6, .12)
# Six more things it stops, one on each beat, going up; the last is a flat no.
for k, m in enumerate((65, 69, 72, 76, 79)): put(pluck(m, .6), 40 + k * .5, .2, (-.3, .3)[k % 2], .4); put(click(), 40.125 + k * .5, .4)
put(boom(.8), 42.5, .4); put(click(), 42.625, .7, send=.2); put(pluck(53, .8), 42.5, .24, send=.4)
SHIFT = 8.0
put(whoosh(.5), 38.6, .12); put(whoosh(.5), 42.1, .12)
put(bell(72), 43.5, .09, send=.5); put(bell(84), 44.5, .13, send=.5); put(boom(.8), 44.5, .35)
for k in range(4): put(pluck(72 + (0, 4, 7, 12)[k]), 45.75 + k * .08, .12, send=.5)
SHIFT = 10.0
put(whoosh(.5), 46.1, .12)
put(bell(84), 49.45, .10, send=.5); put(boom(.8), 49.45, .3)
for k in range(11): put(click(), 49.4 + k * .7 / 11, .10)
# The last button, and home.
put(pad([53, 57, 60, 64], 1.6), 51, .09, send=.6); put(pluck(72), 51.75, .16, send=.5); put(click(), 52.45, .9, send=.3)
put(boom(3), 52.95, .55); put(pad([48, 55, 60, 64, 67], 2), 52.95, .13, send=.8)
for k, m in enumerate((72, 76, 79, 84)): put(pluck(m, 1.2), 52.95 + k * .125, .17, (-.3, .3)[k % 2], .7)

# A short room, made of decaying noise.
t = T(1.5); room = np.stack([smooth(rng.normal(size=len(t)), 4200) * np.exp(-t / .32) for _ in (0, 1)], 1); L = 1 << 22
for c in (0, 1): dry[:, c] += np.fft.irfft(np.fft.rfft(wet[:, c], L) * np.fft.rfft(room[:, c], L), L)[:N] * .035
x = dry[: int(SR * DUR)]; fade = np.minimum(1, (DUR - np.arange(len(x)) / SR) / 1.2)[:, None]
x = np.tanh(x * 1.1) * fade; x = x / np.abs(x).max() * .9
with wave.open(sys.argv[1], "wb") as w: w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes((x * 32767).astype("<i2").tobytes())
