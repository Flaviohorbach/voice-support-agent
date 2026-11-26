// Speech-to-text on the 30 labeled messages, read aloud.
//   npm run eval:voice                   every transcriber with a key, synthetic clips
//   npm run eval:voice -- --set=real     your own recordings in eval/audio/real/<id>.<ext>
// For each clip: word error rate against the written message, and whether the
// triage outcome is the same as for the written text (keyword classifier, so
// it costs no model call). Resumable: transcripts are saved after each clip.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { createShopModel } from "../src/lib/model";
import { applySafetyNet, classifyWithKeywords, type Category } from "../src/triage/classify";
import { planFor } from "../src/triage/route";
import { createGeminiTranscriber, createWhisper, type Transcriber } from "../src/voice/transcribe";
import { wordErrorRate } from "../src/voice/wer";

interface Case {
  id: string;
  text: string;
  category: Category;
}

const set = process.argv.find((a) => a.startsWith("--set="))?.slice(6) ?? "synthetic";
const dir = `eval/audio/${set}`;
const RESULTS = `eval/voice-results.${set}.json`;
const MIME: Record<string, string> = { ".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".webm": "audio/webm" };

const cases: Case[] = JSON.parse(readFileSync("eval/cases.json", "utf8"));
const files = existsSync(dir) ? readdirSync(dir) : [];
const clipOf = (id: string) => files.find((f) => f.slice(0, -extname(f).length) === id);

const transcribers: [string, Transcriber | null][] = [
  ["whisper", createWhisper(process.env.GROQ_API_KEY)],
  ["gemini", process.env.GEMINI_API_KEY ? createGeminiTranscriber(createShopModel()) : null],
];

type Saved = Record<string, Record<string, { transcript: string; ms: number } | { error: string }>>;
const saved: Saved = existsSync(RESULTS) ? JSON.parse(readFileSync(RESULTS, "utf8")).runs : {};

const outcome = (text: string, id: string) => {
  const { classification } = applySafetyNet(classifyWithKeywords(text), text);
  return `${classification.category}/${classification.urgent ? "urgente" : "normal"}/${planFor(classification, id).resolution}`;
};

for (const c of cases) {
  const file = clipOf(c.id);
  if (!file) continue;
  const audio = new Uint8Array(readFileSync(join(dir, file)));
  for (const [name, transcribe] of transcribers) {
    if (!transcribe || (saved[c.id]?.[name] && !("error" in saved[c.id]![name]!))) continue;
    const start = performance.now();
    try {
      const { text } = await transcribe(audio, MIME[extname(file)] ?? "audio/ogg");
      (saved[c.id] ??= {})[name] = { transcript: text, ms: Math.round(performance.now() - start) };
    } catch (error) {
      (saved[c.id] ??= {})[name] = { error: (error as Error).message.slice(0, 160) };
    }
    writeFileSync(RESULTS, JSON.stringify({ set, runs: saved }, null, 2) + "\n");
    process.stdout.write(".");
    // Groq's free tier allows 20 transcriptions a minute.
    if (name === "whisper") await new Promise((resolve) => setTimeout(resolve, 3_100));
  }
}

console.log(`\n\nSet "${set}": ${cases.filter((c) => clipOf(c.id)).length} clips\n`);
const summary: Record<string, unknown> = {};
for (const [name] of transcribers) {
  const runs = cases.flatMap((c) => {
    const r = saved[c.id]?.[name];
    return r && "transcript" in r ? [{ c, ...r }] : [];
  });
  const errors = cases.filter((c) => {
    const r = saved[c.id]?.[name];
    return r && "error" in r;
  }).length;
  if (runs.length === 0 && errors === 0) continue;
  const wers = runs.map((r) => wordErrorRate(r.c.text, r.transcript));
  const same = runs.filter((r) => outcome(r.transcript, r.c.id) === outcome(r.c.text, r.c.id));
  const ms = runs.map((r) => r.ms).sort((a, b) => a - b);
  const stats = {
    clips: runs.length,
    errors,
    meanWer: wers.length ? Number((wers.reduce((a, b) => a + b, 0) / wers.length).toFixed(3)) : null,
    exact: wers.filter((w) => w === 0).length,
    sameTriage: same.length,
    medianMs: ms.length ? ms[Math.floor(ms.length / 2)] : null,
  };
  summary[name] = stats;
  console.log(`${name.padEnd(8)} WER ${stats.meanWer} · ${stats.exact}/${stats.clips} exact · same triage ${stats.sameTriage}/${stats.clips} · median ${stats.medianMs} ms · ${errors} errors`);
  for (const r of runs) {
    const wer = wordErrorRate(r.c.text, r.transcript);
    if (wer > 0) console.log(`   ${r.c.id.padEnd(16)} WER ${wer.toFixed(2)}  "${r.transcript}"`);
  }
}
writeFileSync(RESULTS, JSON.stringify({ set, summary, runs: saved }, null, 2) + "\n");
