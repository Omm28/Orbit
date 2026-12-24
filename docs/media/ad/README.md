# The film

`ad.html` is the whole film: one page whose picture at any moment is a function of the time (`seek(t)`). Open it in a browser to watch it without sound.

What is real in it, and what is drawn:

- **The two orders** at the start are a run of `npm run demo -- --live` with Gemini 3.1 Flash-Lite and the request guard switched off (`"requests": "off"` in the policy). The shop received two.
- **The shop's pages** are screenshots of the demo shop, in the states a second run went through, with the guard on. The numbers on the elements are the ones Orbit gave them in that run, and the request on the orange card is the one it stopped (`run.json`).
- **The trace** is that run's own `trace.html`.
- **The scores** are from the reports for [Gemini 3.1 Flash-Lite](../../evals/mock.md) (2/6 hard runs, and 42/42 of everything else) and [Gemini 4 Hydrogen](../../evals/mock-gemini-4-hydrogen.md) (5/5 hard runs; it ran only those). Small samples. Two fixes to the guard were made between the two runs, nothing else in Orbit's code.
- **Drawn:** the cursor, the camera, and the card and voice bubble. In a terminal the question is a line of text; with `--voice` or `orbit guard` it is a small window.
- **The five buttons** ("Continue", "Yes, place it", "Bestellung abschicken", "Delete", "✓") are a [test](../../../tests/browser/requestGuard.test.ts): the shop receives nothing for any of them.
- **The list after "Not just orders"** is what a [test](../../../tests/browser/filmClaims.test.ts) sends from a button that says "Continue": Orbit asks before the first five and the server receives nothing after a no; the upload, where the agent itself names the file, is refused without asking. The words are shortened from Orbit's own questions.

To make it again (needs ffmpeg, and Python with numpy for the sound):

```bash
npx ts-node -T docs/media/ad/capture.ts <trace.html of the run>   # the pages
python docs/media/ad/soundtrack.py sound.wav                      # the music, synthesised
node docs/media/ad/render.js docs/media/orbit-ad.mp4 sound.wav    # the film
```

GitHub shows no player for a video in a repo, so the main README links to the film on jsDelivr, at a fixed commit. After changing the film, put the new commit in those two links.

Fonts: Host Grotesk and JetBrains Mono, both under the SIL Open Font License (texts in `fonts/`).
