import { TriageDesk } from "@/components/triage-desk";

export default function Home() {
  // Read on the server: the page only learns whether a channel is real, never its keys.
  const channels = {
    whisper: Boolean(process.env.GROQ_API_KEY),
    voice: Boolean(process.env.ELEVENLABS_API_KEY),
    telegramBot: process.env.TELEGRAM_BOT_USERNAME || null,
    telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN),
    trello: Boolean(process.env.TRELLO_API_KEY && process.env.TRELLO_TOKEN && process.env.TRELLO_LIST_ID),
    alerts: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_OPS_CHAT_ID),
  };
  return (
    <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
      <p className="text-sm font-medium text-accent">Atendimento por voz</p>
      <h1 className="mt-1 font-display text-3xl font-bold text-balance sm:text-4xl">O cliente manda um áudio, a loja responde em texto e em voz</h1>
      <p className="mt-3 max-w-3xl text-muted">
        Áudios e mensagens chegam pelo Telegram ou por este painel e entram numa fila. O Whisper transcreve (o Gemini cobre se ele falhar), um modelo classifica e o
        código decide: responder sozinho, criar um card no Trello ou alertar a equipe. A resposta sai em texto e, para áudios, também em voz pelo ElevenLabs. A gravação
        do cliente é apagada assim que vira texto.
      </p>
      <TriageDesk channels={channels} />
      <footer className="mt-12 border-t border-line pt-4 text-sm text-muted">
        Projeto de portfólio, com uma loja fictícia. Mensagens e transcrições aparecem neste painel público e são apagadas em 7 dias: não fale nem escreva dados pessoais.
      </footer>
    </main>
  );
}
