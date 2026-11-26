import { httpError, TransientError, errorMessage } from "../lib/errors";

export interface Speech {
  bytes: Uint8Array;
  mime: string;
  characters: number;
}

/** Text to speech. Optional: without it, voice messages are answered in text only. */
export type Speaker = (text: string) => Promise<Speech>;

/**
 * Flash is ElevenLabs' cheapest, lowest-latency multilingual model: it costs
 * half the credits of the standard one, which matters on a 10,000-credit free month.
 */
export const ELEVENLABS_MODEL = "eleven_flash_v2_5";
/** A premade voice from ElevenLabs' default library, usable on the free plan. Override with ELEVENLABS_VOICE_ID. */
export const DEFAULT_VOICE_ID = "EXAVITQu4vr4xnSDxMaL";
/** MP3: Telegram's sendVoice takes it, and every browser plays it. */
const OUTPUT_FORMAT = "mp3_44100_64";

export function createElevenLabs(config: { apiKey?: string; voiceId?: string }, fetchImpl: typeof fetch = fetch): Speaker | null {
  const { apiKey, voiceId = DEFAULT_VOICE_ID } = config;
  if (!apiKey) return null;
  return async (text) => {
    let response: Response;
    try {
      response = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${OUTPUT_FORMAT}`, {
        method: "POST",
        headers: { "xi-api-key": apiKey, "content-type": "application/json", accept: "audio/mpeg" },
        body: JSON.stringify({ text, model_id: ELEVENLABS_MODEL, language_code: "pt" }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new TransientError(`ElevenLabs não respondeu: ${errorMessage(error)}`);
    }
    if (!response.ok) throw httpError("ElevenLabs", response.status, await response.text());
    return { bytes: new Uint8Array(await response.arrayBuffer()), mime: "audio/mpeg", characters: text.length };
  };
}

/**
 * What the voice says. Protocol codes like "3F9A0B12" are read letter by
 * letter by a person on the phone; a TTS model reads "3F9A" as a number.
 * Spelling them out with spaces makes it say each character.
 */
export function forSpeech(text: string): string {
  return text.replace(/Protocolo ([0-9A-F]{8})/g, (_, code: string) => `Protocolo ${code.split("").join(" ")}`);
}
