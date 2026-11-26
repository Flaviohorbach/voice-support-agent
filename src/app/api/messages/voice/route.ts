import { randomUUID } from "node:crypto";
import { MAX_VOICE_SECONDS } from "@/lib/channels";
import { clientIp } from "@/lib/client-ip";
import { createRateLimiter } from "@/lib/rate-limit";
import { DAILY_MESSAGE_LIMIT, drainAfterResponse, getRepo } from "@/lib/runtime";

const limiter = createRateLimiter({ limit: 4, windowMs: 10 * 60_000 });
const MAX_BYTES = 1024 * 1024;
const ACCEPTED = /^audio\/(webm|ogg|mp4|mpeg|wav|x-m4a)/;

/**
 * A recording from the panel's microphone button. It waits in the database
 * only until the worker transcribes it, then it is deleted.
 */
export async function POST(request: Request) {
  const { allowed, retryAfterMs } = limiter(clientIp(request));
  if (!allowed) return Response.json({ error: "Muitas mensagens em pouco tempo. Tente de novo em alguns minutos." }, { status: 429, headers: { "Retry-After": String(Math.ceil(retryAfterMs / 1000)) } });

  const form = await request.formData().catch(() => null);
  const file = form?.get("audio");
  const seconds = Math.round(Number(form?.get("seconds")));
  if (!(file instanceof Blob) || !ACCEPTED.test(file.type)) return Response.json({ error: "Envie um áudio gravado pelo navegador." }, { status: 400 });
  if (file.size > MAX_BYTES || !Number.isFinite(seconds) || seconds > MAX_VOICE_SECONDS) return Response.json({ error: `O áudio pode ter até ${MAX_VOICE_SECONDS} segundos.` }, { status: 400 });
  if (seconds < 1) return Response.json({ error: "Áudio curto demais." }, { status: 400 });

  const repo = await getRepo();
  if ((await repo.countSince(24)) >= DAILY_MESSAGE_LIMIT) return Response.json({ error: "O limite de mensagens de hoje acabou. Volte amanhã." }, { status: 429 });
  await repo.purgeOld();

  const id = randomUUID();
  await repo.insert({
    id,
    source: "web",
    externalId: id,
    chatId: null,
    text: "",
    simulate: null,
    voice: { seconds, bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type },
  });
  drainAfterResponse();
  return Response.json({ id }, { status: 202 });
}
