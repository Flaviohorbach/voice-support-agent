import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { Board, Messenger } from "../src/lib/channels";
import { createPglite, createRepository, type Db, type Repository } from "../src/lib/db";
import { PermanentError, TransientError } from "../src/lib/errors";
import type { Classification } from "../src/triage/classify";
import { runNext, type WorkerDeps } from "../src/triage/worker";
import { forSpeech, type Speaker } from "../src/voice/speak";
import { chainTranscribers, createWhisper, type Transcriber } from "../src/voice/transcribe";

const exchange: Classification = { category: "troca", urgent: false, faqTopic: "nenhum", summary: "Quer trocar o tamanho" };
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53]);
const MP3 = new Uint8Array([0x49, 0x44, 0x33]);

let db: Db;
let repo: Repository;
let texts: string[];
let voices: number;
let downloads: number;
let transcriptions: number;
let spoken: string[];
let classified: string[];

function deps(overrides: Partial<WorkerDeps> = {}): WorkerDeps {
  const telegram: Messenger = {
    configured: true,
    send: async (_chat, text) => (texts.push(text), { simulated: false }),
    download: async () => (downloads++, { bytes: OGG, mime: "audio/ogg" }),
    sendVoice: async () => (voices++, { simulated: false }),
  };
  const trello: Board = { configured: true, createCard: async () => ({ simulated: false, url: "https://trello.com/c/x", reused: false }) };
  return {
    repo,
    classify: async (text) => (classified.push(text), exchange),
    dailyModelLimit: 100,
    telegram,
    trello,
    transcribe: async () => (transcriptions++, { text: "Quero trocar o tamanho do tênis", provider: "whisper" }),
    speak: async (text) => (spoken.push(text), { bytes: MP3, mime: "audio/mpeg", characters: text.length }),
    dailyVoiceLimit: 20,
    ...overrides,
  };
}

async function receiveVoice(options: { web?: boolean } = {}) {
  const id = randomUUID();
  await repo.insert({
    id,
    source: options.web ? "web" : "telegram",
    externalId: id,
    chatId: options.web ? null : "customer",
    text: "",
    simulate: null,
    voice: options.web ? { seconds: 4, bytes: OGG, mime: "audio/webm" } : { ref: "file-1", seconds: 4 },
  });
  return id;
}

const makeDue = () => db.query("UPDATE messages SET next_attempt_at = now() WHERE status = 'retry'");

beforeEach(async () => {
  db = await createPglite();
  repo = createRepository(db);
  texts = [];
  voices = 0;
  downloads = 0;
  transcriptions = 0;
  spoken = [];
  classified = [];
});

describe("a voice message", () => {
  it("is transcribed, triaged like text, and answered in text and then in voice", async () => {
    const id = await receiveVoice();
    expect(await runNext(deps())).toBe("done");
    const { message, steps } = (await repo.get(id))!;
    expect(message.text).toBe("Quero trocar o tamanho do tênis");
    expect(classified).toEqual(["Quero trocar o tamanho do tênis"]);
    expect(steps.map((s) => s.step)).toEqual(["transcribe", "classify", "reply", "voice", "card"]);
    expect(texts).toHaveLength(1);
    expect(voices).toBe(1);
    expect(await repo.audio(id, "reply")).not.toBeNull();
  });

  it("speaks the protocol letter by letter", async () => {
    await receiveVoice();
    await runNext(deps());
    expect(spoken[0]).toMatch(/Protocolo ([0-9A-F] ){7}[0-9A-F]/);
    expect(forSpeech("Protocolo 3F9A0B12.")).toBe("Protocolo 3 F 9 A 0 B 1 2.");
  });

  it("deletes the customer's recording as soon as it is transcribed", async () => {
    const id = await receiveVoice({ web: true });
    expect(await repo.audio(id, "input")).not.toBeNull();
    await runNext(deps());
    expect(await repo.audio(id, "input")).toBeNull();
    const { events } = (await repo.get(id))!;
    expect(events.some((e) => e.detail?.includes("gravação foi apagada"))).toBe(true);
  });

  it("is not downloaded or transcribed again when a later step is retried", async () => {
    const id = await receiveVoice();
    let fail = true;
    const flaky: Board = {
      configured: true,
      createCard: async () => {
        if (fail) {
          fail = false;
          throw new TransientError("Trello 503");
        }
        return { simulated: false, url: "https://trello.com/c/x", reused: false };
      },
    };
    expect(await runNext(deps({ trello: flaky }))).toBe("retry");
    await makeDue();
    expect(await runNext(deps({ trello: flaky }))).toBe("done");
    expect(downloads).toBe(1);
    expect(transcriptions).toBe(1);
    expect(texts).toHaveLength(1);
    expect(voices).toBe(1);
    expect((await repo.get(id))!.message.status).toBe("done");
  });

  it("asks the customer to repeat when there is no speech, without calling the model", async () => {
    const id = await receiveVoice();
    expect(await runNext(deps({ transcribe: async () => ({ text: "  ", provider: "whisper" }) }))).toBe("done");
    const { message } = (await repo.get(id))!;
    expect(message.resolution).toBe("unclear");
    expect(texts[0]).toMatch(/Não consegui entender/);
    expect(classified).toHaveLength(0);
    expect(voices).toBe(0);
  });

  it("retries later when transcription fails for a reason a retry can fix", async () => {
    await receiveVoice();
    const failing: Transcriber = async () => Promise.reject(new TransientError("Whisper 503"));
    expect(await runNext(deps({ transcribe: failing }))).toBe("retry");
    expect(texts).toHaveLength(0);
  });
});

describe("the voice answer is optional", () => {
  it("a text-to-speech failure leaves the customer with the text, and the message is done", async () => {
    const id = await receiveVoice();
    const broken: Speaker = async () => Promise.reject(new PermanentError("ElevenLabs respondeu 401"));
    expect(await runNext(deps({ speak: broken }))).toBe("done");
    const { steps, events } = (await repo.get(id))!;
    expect(texts).toHaveLength(1);
    expect(steps.find((s) => s.step === "voice")!.result).toMatchObject({ sent: false });
    expect(events.some((e) => e.detail?.includes("o cliente ficou com o texto"))).toBe(true);
  });

  it("stops speaking at the daily limit", async () => {
    await receiveVoice();
    await receiveVoice();
    await runNext(deps({ dailyVoiceLimit: 1 }));
    await runNext(deps({ dailyVoiceLimit: 1 }));
    expect(voices).toBe(1);
    expect(texts).toHaveLength(2);
  });

  it("text messages are never spoken", async () => {
    const id = randomUUID();
    await repo.insert({ id, source: "telegram", externalId: id, chatId: "customer", text: "Quero trocar o tamanho", simulate: null });
    await runNext(deps());
    expect(spoken).toHaveLength(0);
    expect(downloads).toBe(0);
  });
});

describe("transcription chain", () => {
  const ok = (provider: string): Transcriber => async () => ({ text: "oi", provider });
  const down: Transcriber = async () => Promise.reject(new TransientError("503"));
  const refused: Transcriber = async () => Promise.reject(new PermanentError("401"));

  it("falls back to Gemini and says why", async () => {
    const result = await chainTranscribers(down, ok("gemini"))(OGG, "audio/ogg");
    expect(result).toEqual({ text: "oi", provider: "gemini", fallbackReason: "503" });
  });

  it("when both fail, keeps the error a retry can fix", async () => {
    await expect(chainTranscribers(refused, down)(OGG, "audio/ogg")).rejects.toBeInstanceOf(TransientError);
  });

  it("skips services without a key", async () => {
    const result = await chainTranscribers(createWhisper(undefined), ok("gemini"))(OGG, "audio/ogg");
    expect(result.provider).toBe("gemini");
  });

  it("sends Whisper the language and a file name with the right extension", async () => {
    let sent: FormData | null = null;
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      sent = init.body as FormData;
      return new Response(JSON.stringify({ text: " Olá " }), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await createWhisper("key", fakeFetch)!(OGG, "audio/webm");
    expect(result).toEqual({ text: "Olá", provider: "whisper" });
    expect(sent!.get("language")).toBe("pt");
    expect((sent!.get("file") as File).name).toBe("audio.webm");
  });

  it("treats a rejected key as permanent and a rate limit as transient", async () => {
    const status = (code: number) => (async () => new Response("no", { status: code })) as unknown as typeof fetch;
    await expect(createWhisper("key", status(401))!(OGG, "audio/ogg")).rejects.toBeInstanceOf(PermanentError);
    await expect(createWhisper("key", status(429))!(OGG, "audio/ogg")).rejects.toBeInstanceOf(TransientError);
  });
});

describe("word error rate", () => {
  it("ignores case, accents and punctuation", async () => {
    const { wordErrorRate } = await import("../src/voice/wer");
    expect(wordErrorRate("Vocês aceitam Pix?", "voces aceitam pix")).toBe(0);
  });

  it("counts substitutions, deletions and insertions against the reference length", async () => {
    const { wordErrorRate } = await import("../src/voice/wer");
    expect(wordErrorRate("quero trocar o tênis", "quero trocar tênis")).toBe(0.25);
    expect(wordErrorRate("quero trocar o tênis", "quero trocar o tênis azul")).toBe(0.25);
    expect(wordErrorRate("quero trocar o tênis", "quero voltar o tênis")).toBe(0.25);
  });
});
