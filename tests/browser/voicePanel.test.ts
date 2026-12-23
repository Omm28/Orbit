// The voice window, with Chromium's fake microphone playing a tone and a
// stand-in transcriber, so no model is called: what is "heard" is scripted.

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { VoicePanel } from "../../src/voice/VoicePanel";

/** One second of a 440 Hz tone, as 16 kHz WAV: something for the fake microphone to play. */
function toneFile(): string {
  const rate = 16000, n = rate, b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-mic-")), "tone.wav");
  fs.writeFileSync(file, b);
  return file;
}

const mic = toneFile();
let panel: VoicePanel | undefined;
afterEach(async () => { await panel?.close(); panel = undefined; });

async function openWith(heard: string[]) {
  const recordings: string[] = [];
  panel = await VoicePanel.open({
    headless: true, fakeMicrophone: mic,
    transcribe: async (wav) => { recordings.push(wav); return heard.shift() ?? ""; },
  });
  return { panel, page: panel.page, recordings };
}

/** Taps the talk button, lets the fake microphone play a moment, taps again. */
async function speak(page: VoicePanel["page"]) {
  await page.click("#talk");
  await page.waitForSelector("#talk.on");
  await page.waitForTimeout(1500);
  await page.click("#talk");
}

describe("voice window", () => {
  it("records real audio and approves on a clear spoken yes", async () => {
    const { panel, page, recordings } = await openWith(["Yes, go ahead"]);
    const answer = panel.approve('Allow clicking "Buy now" once?');
    await page.waitForSelector("#answerBox:not([hidden])");
    expect(await page.textContent("#prompt")).toBe('Allow clicking "Buy now" once?');
    await speak(page);

    expect(await answer).toBe(true);
    expect(await page.textContent("#heard")).toBe("Heard: “Yes, go ahead” → yes");
    const wav = Buffer.from(recordings[0], "base64");
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.length).toBeGreaterThan(44 + 16000 * 2 * 0.2); // at least 0.2 s of sound
  });

  it.each([["No, wait"], ["yes, wait"], [""]])("refuses when it hears %j", async (words) => {
    const { panel, page } = await openWith([words]);
    const answer = panel.approve("Allow opening https://pay.example.com once?");
    await page.waitForSelector("#answerBox:not([hidden])");
    await speak(page);
    expect(await answer).toBe(false);
  });

  it("takes the buttons as answers too", async () => {
    const { panel, page } = await openWith([]);
    let answer = panel.approve("Allow it once?");
    await page.click("#yes");
    expect(await answer).toBe(true);
    answer = panel.approve("And this one?");
    await page.click("#no");
    expect(await answer).toBe(false);
  });

  it("answers no when the window is closed instead", async () => {
    const { panel, page } = await openWith([]);
    const answer = panel.approve("Allow it once?");
    await page.waitForSelector("#answerBox:not([hidden])");
    await page.close();
    expect(await answer).toBe(false);
  });

  it("puts the spoken task in an editable box and runs what is there when Run is pressed", async () => {
    const { panel, page } = await openWith(["find the cheapest laptop on the demo store"]);
    const task = panel.askTask();
    await page.waitForSelector("#taskBox:not([hidden])");
    await speak(page);
    await page.waitForFunction(() => (document.querySelector("#task") as HTMLTextAreaElement).value.length > 0);
    expect(await page.inputValue("#task")).toBe("find the cheapest laptop on the demo store");
    await page.fill("#task", "find the cheapest laptop on the demo store and buy it");
    await page.click("#run");
    expect(await task).toBe("find the cheapest laptop on the demo store and buy it");
  });
});
