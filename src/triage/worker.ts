import type { Board, Messenger } from "../lib/channels";
import type { MessageRow, Repository } from "../lib/db";
import { errorMessage, isPermanent, PermanentError, TransientError } from "../lib/errors";
import { forSpeech, type Speaker } from "../voice/speak";
import type { Transcriber } from "../voice/transcribe";
import { applySafetyNet, CATEGORY_LABELS, classifyWithKeywords, type Classification, type ClassifyResult } from "./classify";
import { planFor, protocolOf, UNCLEAR_REPLY, withVoice, type Plan, type Step } from "./route";

export interface WorkerDeps {
  repo: Repository;
  /** The model classifier. It may throw: the worker then falls back to keywords instead of failing. */
  classify: (text: string) => Promise<Classification>;
  /** Model classifications per day, to keep the free quota for the visitors who come later. */
  dailyModelLimit: number;
  telegram: Messenger;
  trello: Board;
  opsChatId?: string;
  /** Speech to text for voice messages. */
  transcribe?: Transcriber;
  /** Text to speech for the answer. Without it, voice messages get text only. */
  speak?: Speaker | null;
  /** Spoken answers per day: the free text-to-speech quota is 10,000 characters a month. */
  dailyVoiceLimit?: number;
}

/** After the last one, the message goes to the failure queue for a person. */
export const MAX_ATTEMPTS = 4;
/** Wait before attempts 2, 3 and 4. Growing waits give a struggling service room to recover. */
export const BACKOFF_SECONDS = [30, 120, 600] as const;
export const backoffSeconds = (attempt: number) => BACKOFF_SECONDS[Math.min(attempt, BACKOFF_SECONDS.length) - 1]!;

export interface StoredClassification extends ClassifyResult {
  forcedUrgent: boolean;
}

/**
 * The model when it can, keywords when it cannot. A broken classifier should
 * make the triage worse, not stop it: the message still gets an answer.
 */
async function classifyMessage(deps: WorkerDeps, text: string): Promise<StoredClassification> {
  let result: ClassifyResult;
  if ((await deps.repo.modelClassificationsToday()) >= deps.dailyModelLimit) {
    result = { classification: classifyWithKeywords(text), method: "keywords", modelCalls: 0, fallbackReason: "limite diário do modelo atingido" };
  } else {
    try {
      result = { classification: await deps.classify(text), method: "model", modelCalls: 1 };
    } catch (error) {
      result = { classification: classifyWithKeywords(text), method: "keywords", modelCalls: 1, fallbackReason: `modelo indisponível (${errorMessage(error).slice(0, 80)})` };
    }
  }
  const { classification, forcedUrgent } = applySafetyNet(result.classification, text);
  return { ...result, classification, forcedUrgent };
}

/** The customer's recording: saved by the panel, or still on Telegram's servers. */
async function inputAudio(deps: WorkerDeps, message: MessageRow): Promise<{ bytes: Uint8Array; mime: string }> {
  const stored = await deps.repo.audio(message.id, "input");
  if (stored) return stored;
  if (message.audio_ref && deps.telegram.download) return deps.telegram.download(message.audio_ref);
  throw new PermanentError("O áudio não está mais disponível");
}

/**
 * Speech to text, once per message. The transcript replaces the empty text,
 * and the recording is deleted right away: from here on, a voice message is
 * a text message and goes through the same triage.
 */
async function transcribeMessage(deps: WorkerDeps, message: MessageRow): Promise<string> {
  if (!deps.transcribe) throw new PermanentError("Transcrição não configurada");
  const audio = await inputAudio(deps, message);
  const transcript = await deps.transcribe(audio.bytes, audio.mime);
  const text = transcript.text.slice(0, 600);
  await deps.repo.saveTranscript(message.id, text);
  await deps.repo.saveStep(message.id, "transcribe", { provider: transcript.provider, fallbackReason: transcript.fallbackReason ?? null, characters: text.length });
  await deps.repo.deleteAudio(message.id, "input");
  const by = transcript.provider === "whisper" ? "pelo Whisper" : `pelo Gemini${transcript.fallbackReason ? ` (Whisper falhou: ${transcript.fallbackReason})` : ""}`;
  await deps.repo.event(message.id, "step", text ? `Áudio transcrito ${by}. A gravação foi apagada` : `Nenhuma fala reconhecida ${by}. A gravação foi apagada`);
  return text;
}

/**
 * The spoken answer. Never fails the message: the customer already has the
 * text, so a voice problem is recorded and the triage goes on.
 */
async function speakReply(deps: WorkerDeps, message: MessageRow, reply: string): Promise<Record<string, unknown>> {
  if (!deps.speak) return { sent: false, reason: "voz não configurada" };
  if ((await deps.repo.voiceRepliesToday()) >= (deps.dailyVoiceLimit ?? 20)) return { sent: false, reason: "limite diário de respostas em voz" };
  try {
    const speech = await deps.speak(forSpeech(reply));
    await deps.repo.saveAudio(message.id, "reply", speech.mime, speech.bytes);
    let channel = "web";
    if (message.source === "telegram" && message.chat_id && deps.telegram.sendVoice) {
      channel = (await deps.telegram.sendVoice(message.chat_id, speech)).simulated ? "simulated" : "telegram";
    }
    return { sent: true, channel, characters: speech.characters };
  } catch (error) {
    return { sent: false, reason: errorMessage(error).slice(0, 160) };
  }
}

async function runStep(deps: WorkerDeps, message: MessageRow, plan: Plan, step: Step, done: Map<string, Record<string, unknown>>): Promise<Record<string, unknown>> {
  switch (step) {
    case "voice":
      return speakReply(deps, message, plan.reply);
    case "reply": {
      if (message.source !== "telegram" || !message.chat_id) return { channel: "web", text: plan.reply };
      const sent = await deps.telegram.send(message.chat_id, plan.reply);
      return { channel: sent.simulated ? "simulated" : "telegram", text: plan.reply };
    }
    case "card": {
      // Demo switches: show a retry, or a failure no retry can fix.
      if (message.simulate === "permanent") throw new PermanentError("Simulação: o Trello recusou o token (401)");
      if (message.simulate === "transient" && message.attempts === 1) throw new TransientError("Simulação: o Trello não respondeu (503)");
      const card = await deps.trello.createCard({
        title: plan.card!.title,
        description: `Mensagem do cliente:\n${message.text}\n\nProtocolo ${protocolOf(message.id)} · canal ${message.source}`,
        urgent: plan.card!.urgent,
        marker: `triage:${message.id}`,
      });
      return { ...card };
    }
    case "alert": {
      const cardUrl = (done.get("card")?.url as string | null | undefined) ?? null;
      // The first line already says it is urgent; the card title says it again for the board.
      const subject = plan.card!.title.replace(/^URGENTE · /, "");
      const text = `Urgente · protocolo ${protocolOf(message.id)}\n${subject[0]!.toUpperCase()}${subject.slice(1)}${cardUrl ? `\n${cardUrl}` : ""}`;
      if (!deps.opsChatId) return { simulated: true, text };
      const sent = await deps.telegram.send(deps.opsChatId, text);
      return { simulated: sent.simulated, text };
    }
  }
}

const STEP_LABELS: Record<Step, string> = {
  reply: "Resposta ao cliente",
  voice: "Resposta em voz",
  card: "Card no Trello",
  alert: "Alerta da equipe no Telegram",
};

function stepNote(result: Record<string, unknown>): string {
  if (result.sent === false) return ` (não enviada: ${result.reason}; o cliente ficou com o texto)`;
  if (result.simulated || result.channel === "simulated") return " (simulado: canal não configurado)";
  if (result.reused) return " (já existia: nada foi duplicado)";
  return "";
}

/**
 * Runs what is left for one message. Every finished step is recorded, so a
 * retry skips it: the customer is not answered twice and the model is not
 * called again for a message it already classified.
 */
export async function processMessage(deps: WorkerDeps, message: MessageRow): Promise<string> {
  const { repo } = deps;
  const done = await repo.steps(message.id);

  let text = message.text;
  if (message.kind === "voice" && !done.has("transcribe")) text = await transcribeMessage(deps, message);

  if (message.kind === "voice" && text.trim() === "") {
    if (!done.has("reply")) {
      const result = await runStep(deps, message, { resolution: "unclear", steps: ["reply"], reply: UNCLEAR_REPLY, card: null }, "reply", done);
      await repo.saveStep(message.id, "reply", result);
      await repo.event(message.id, "step", `Pedido para repetir o áudio${stepNote(result)}`);
    }
    await repo.finish(message.id, "unclear");
    await repo.event(message.id, "done", "Sem fala reconhecível: cliente convidado a repetir");
    return "unclear";
  }

  let stored = done.get("classify") as unknown as StoredClassification | undefined;
  if (!stored) {
    stored = await classifyMessage(deps, text);
    await repo.saveStep(message.id, "classify", stored as unknown as Record<string, unknown>);
    await repo.saveClassification(message.id, { category: stored.classification.category, urgent: stored.classification.urgent, method: stored.method });
    const how = stored.method === "model" ? "pelo modelo" : `por palavras-chave: ${stored.fallbackReason}`;
    await repo.event(message.id, "step", `Classificada como ${CATEGORY_LABELS[stored.classification.category]}${stored.classification.urgent ? ", urgente" : ""} ${how}${stored.forcedUrgent ? ". Marcada urgente por regra em código" : ""}`);
  }

  const plan = withVoice(planFor(stored.classification, message.id), message.kind);
  for (const step of plan.steps) {
    if (done.has(step)) continue;
    const result = await runStep(deps, { ...message, text }, plan, step, done);
    await repo.saveStep(message.id, step, result);
    done.set(step, result);
    await repo.event(message.id, "step", `${STEP_LABELS[step]}: ${result.sent === false ? "pulada" : "feito"}${stepNote(result)}`);
  }
  await repo.finish(message.id, plan.resolution);
  await repo.event(message.id, "done", plan.resolution === "auto_answered" ? "Resolvida automaticamente" : plan.resolution === "urgent" ? "Encaminhada como urgente" : "Encaminhada para a equipe");
  return plan.resolution;
}

export type RunOutcome = "idle" | "done" | "retry" | "dead";

/** Takes one due message from the queue and works on it. */
export async function runNext(deps: WorkerDeps): Promise<RunOutcome> {
  const message = await deps.repo.claimNext();
  if (!message) return "idle";
  await deps.repo.event(message.id, "attempt", `Tentativa ${message.attempts} de ${MAX_ATTEMPTS}`);
  try {
    await processMessage(deps, message);
    return "done";
  } catch (error) {
    const reason = errorMessage(error);
    if (isPermanent(error) || message.attempts >= MAX_ATTEMPTS) {
      await deps.repo.markDead(message.id, reason);
      await deps.repo.event(message.id, "dead", `${reason}. ${isPermanent(error) ? "Erro que repetir não resolve" : "Tentativas esgotadas"}: foi para a fila de falhas`);
      return "dead";
    }
    const wait = backoffSeconds(message.attempts);
    await deps.repo.scheduleRetry(message.id, wait, reason);
    await deps.repo.event(message.id, "retry_scheduled", `${reason}. Nova tentativa em ${wait} s`);
    return "retry";
  }
}

/** Works through due messages, within a budget so one request never runs for too long. */
export async function drain(deps: WorkerDeps, maxMessages = 5): Promise<RunOutcome[]> {
  const outcomes: RunOutcome[] = [];
  while (outcomes.length < maxMessages) {
    const outcome = await runNext(deps);
    if (outcome === "idle") break;
    outcomes.push(outcome);
  }
  return outcomes;
}
