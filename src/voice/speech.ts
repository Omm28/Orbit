// ──────────────────────────────────────────────────
//  Orbit – Speech to text, and reading a spoken answer
//  Audio is sent to Gemini (VOICE_MODEL, default the cheapest Flash-Lite)
//  whatever model runs the task: Gemini takes audio in, and its free tier
//  covers it. Only the recording of what you said leaves the machine.
// ──────────────────────────────────────────────────

import { GoogleGenAI } from "@google/genai";
import { missingKey } from "../llm/models";

export type Transcriber = (wavBase64: string) => Promise<string>;

export const DEFAULT_VOICE_MODEL = "gemini-3.1-flash-lite";

const INSTRUCTION =
  "Transcribe this recording exactly as spoken, in the language spoken. Reply with the words only: " +
  "no quotes, no notes, no translation. If there is no speech, reply with nothing.";

/** A transcriber backed by Gemini. Throws now, not mid-run, when GEMINI_API_KEY is missing. */
export function geminiTranscriber(model = process.env.VOICE_MODEL || DEFAULT_VOICE_MODEL): Transcriber {
  const missing = missingKey("gemini");
  if (missing) throw new Error(`Voice needs a Gemini key for speech to text. ${missing}`);
  const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return async (wavBase64) => {
    const response = await client.models.generateContent({
      model,
      contents: [{ role: "user", parts: [{ text: INSTRUCTION }, { inlineData: { mimeType: "audio/wav", data: wavBase64 } }] }],
      config: { temperature: 0 },
    });
    const text = (response.text ?? "").trim();
    // Given silence or noise, the model sometimes invents a token ("00:00"); words have letters.
    return /\p{L}/u.test(text) ? text : "";
  };
}

const YES = /^(yes|yeah|yep|yup|sure|ok|okay|approve|approved|allow|go ahead|do it|confirm|confirmed)\b/;
const DOUBT = /\b(no|not|don'?t|do not|never|stop|cancel|wait|hold on|nope|deny|wrong)\b|\?/;

/**
 * Whether a spoken answer approves. Only a clear yes does: it must start
 * with one, and anything doubtful in it ("yes, wait", "no", "yes?") makes
 * it a no. Silence, mumbling, or a misheard word all count as no, like an
 * empty answer at the terminal.
 */
export function spokenYes(heard: string): boolean {
  const text = heard.toLowerCase().replace(/[.!,]+/g, " ").replace(/\s+/g, " ").trim();
  return YES.test(text) && !DOUBT.test(text);
}
