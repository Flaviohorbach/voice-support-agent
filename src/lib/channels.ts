import { httpError, PermanentError, TransientError } from "./errors";

export interface SendResult {
  simulated: boolean;
}

/** Sends a Telegram message. Simulated when no bot is configured, so the demo works without one. */
export interface Messenger {
  readonly configured: boolean;
  send(chatId: string, text: string): Promise<SendResult>;
  /** Fetches a voice note the customer sent, by Telegram's file_id. */
  download?(fileId: string): Promise<{ bytes: Uint8Array; mime: string }>;
  /** Sends a voice note (MP3 or OGG/Opus). */
  sendVoice?(chatId: string, audio: { bytes: Uint8Array; mime: string }): Promise<SendResult>;
}

/** Voice notes longer than this are refused before anything is downloaded. */
export const MAX_VOICE_SECONDS = 60;
/** Telegram bots can download files up to 20 MB; a minute of Opus is about 100 KB. */
const MAX_VOICE_BYTES = 2 * 1024 * 1024;

export interface CardResult {
  simulated: boolean;
  url: string | null;
  /** True when a retry found the card a previous attempt had already created. */
  reused: boolean;
}

export interface Board {
  readonly configured: boolean;
  /** `marker` must be unique per message: it is how a retry finds a card that was already created. */
  createCard(card: { title: string; description: string; urgent: boolean; marker: string }): Promise<CardResult>;
}

const TIMEOUT_MS = 10_000;

async function call(service: string, url: string, init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    // Network failure or timeout: the request may or may not have arrived.
    throw new TransientError(`${service} não respondeu: ${(error as Error).message}`);
  }
  const text = await response.text();
  if (!response.ok) throw httpError(service, response.status, text);
  try {
    return JSON.parse(text);
  } catch {
    throw new TransientError(`${service} devolveu uma resposta inválida`);
  }
}

export function createTelegram(token: string | undefined): Messenger {
  if (!token) return { configured: false, send: async () => ({ simulated: true }) };
  return {
    configured: true,
    async send(chatId, text) {
      await call("Telegram", `https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text }),
      });
      return { simulated: false };
    },
    async download(fileId) {
      const file = (await call("Telegram", `https://api.telegram.org/bot${token}/getFile`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file_id: fileId }),
      })) as { result?: { file_path?: string; file_size?: number } };
      const path = file.result?.file_path;
      if (!path) throw new PermanentError("Telegram não devolveu o caminho do áudio");
      if ((file.result?.file_size ?? 0) > MAX_VOICE_BYTES) throw new PermanentError("Áudio grande demais");
      let response: Response;
      try {
        response = await fetch(`https://api.telegram.org/file/bot${token}/${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch (error) {
        throw new TransientError(`Telegram não entregou o áudio: ${(error as Error).message}`);
      }
      if (!response.ok) throw httpError("Telegram", response.status, "download do áudio");
      return { bytes: new Uint8Array(await response.arrayBuffer()), mime: "audio/ogg" };
    },
    async sendVoice(chatId, audio) {
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("voice", new Blob([Buffer.from(audio.bytes)], { type: audio.mime }), audio.mime === "audio/mpeg" ? "resposta.mp3" : "resposta.ogg");
      await call("Telegram", `https://api.telegram.org/bot${token}/sendVoice`, { method: "POST", body: form });
      return { simulated: false };
    },
  };
}

interface TrelloCard {
  desc: string;
  shortUrl: string;
}

export function createTrello(config: { key?: string; token?: string; listId?: string }): Board {
  const { key, token, listId } = config;
  if (!key || !token || !listId) return { configured: false, createCard: async () => ({ simulated: true, url: null, reused: false }) };
  // In a header, not the query string, so the token does not end up in request logs.
  const headers = { Authorization: `OAuth oauth_consumer_key="${key}", oauth_token="${token}"`, "content-type": "application/json" };
  const base = "https://api.trello.com/1";
  return {
    configured: true,
    async createCard({ title, description, urgent, marker }) {
      // Trello has no idempotency key. A crash after creating a card but before
      // recording it would make the retry create a second one, so look first.
      const cards = (await call("Trello", `${base}/lists/${listId}/cards?fields=desc,shortUrl`, { headers })) as TrelloCard[];
      const existing = cards.find((card) => card.desc.includes(marker));
      if (existing) return { simulated: false, url: existing.shortUrl, reused: true };

      const created = (await call("Trello", `${base}/cards`, {
        method: "POST",
        headers,
        body: JSON.stringify({ idList: listId, name: title.slice(0, 200), desc: `${description}\n\n${marker}`, pos: urgent ? "top" : "bottom" }),
      })) as Partial<TrelloCard>;
      if (!created.shortUrl) throw new PermanentError("Trello não devolveu o link do card");
      return { simulated: false, url: created.shortUrl, reused: false };
    },
  };
}
