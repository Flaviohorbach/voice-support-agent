"use client";

import { useEffect, useRef, useState } from "react";

const MAX_SECONDS = 60;

type State = { kind: "idle" } | { kind: "recording"; seconds: number } | { kind: "ready"; blob: Blob; url: string; seconds: number } | { kind: "sending" };

/** WebM/Opus in Chrome and Firefox, MP4 in Safari. The server accepts all of them. */
function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  return ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
}

/**
 * Records a voice message in the browser and sends it like a Telegram voice
 * note. The customer hears nothing back here: the panel shows the transcript
 * and plays the spoken answer once the queue has handled it.
 */
export function VoiceRecorder({ onSent }: { onSent: (id: string) => void }) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAt = useRef(0);

  // Release the microphone and the preview if the panel goes away mid-recording.
  useEffect(() => {
    return () => {
      if (timer.current) clearInterval(timer.current);
      recorder.current?.stream.getTracks().forEach((track) => track.stop());
    };
  }, []);

  useEffect(() => {
    if (state.kind !== "ready") return;
    const url = state.url;
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [state]);

  async function start() {
    setError(null);
    const mimeType = pickMimeType();
    if (!navigator.mediaDevices?.getUserMedia || mimeType === undefined) {
      setError("Este navegador não grava áudio. Use o Telegram ou escreva a mensagem.");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      setError("Sem acesso ao microfone. Libere a permissão do navegador para gravar.");
      return;
    }
    const chunks: Blob[] = [];
    const media = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32_000 });
    media.ondataavailable = (event) => event.data.size > 0 && chunks.push(event.data);
    media.onstop = () => {
      stream.getTracks().forEach((track) => track.stop());
      if (timer.current) clearInterval(timer.current);
      const seconds = Math.max(1, Math.round((Date.now() - startedAt.current) / 1000));
      const blob = new Blob(chunks, { type: mimeType.split(";")[0] });
      setState({ kind: "ready", blob, url: URL.createObjectURL(blob), seconds: Math.min(seconds, MAX_SECONDS) });
    };
    recorder.current = media;
    startedAt.current = Date.now();
    media.start();
    setState({ kind: "recording", seconds: 0 });
    timer.current = setInterval(() => {
      const seconds = Math.floor((Date.now() - startedAt.current) / 1000);
      if (seconds >= MAX_SECONDS) media.stop();
      else setState({ kind: "recording", seconds });
    }, 250);
  }

  function stop() {
    if (recorder.current?.state === "recording") recorder.current.stop();
  }

  async function send() {
    if (state.kind !== "ready") return;
    const { blob, seconds } = state;
    setState({ kind: "sending" });
    try {
      const form = new FormData();
      form.append("audio", blob, "gravacao");
      form.append("seconds", String(seconds));
      const response = await fetch("/api/messages/voice", { method: "POST", body: form });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Não foi possível enviar o áudio.");
      setState({ kind: "idle" });
      onSent(data.id);
    } catch (e) {
      setError((e as Error).message);
      setState({ kind: "idle" });
    }
  }

  return (
    <div className="mt-3 rounded-lg border border-line bg-surface p-3">
      <p className="text-sm font-medium">Ou fale como um cliente</p>
      <p className="text-xs text-muted">Até {MAX_SECONDS} s. A gravação é apagada assim que é transcrita.</p>

      {state.kind === "idle" && (
        <button type="button" onClick={start} className="mt-2 w-full rounded-lg border border-accent px-4 py-2 font-medium text-accent hover:bg-accent-soft">
          Gravar áudio
        </button>
      )}

      {state.kind === "recording" && (
        <div className="mt-2 flex items-center gap-3">
          <span className="relative flex h-3 w-3" aria-hidden>
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-danger opacity-60 motion-reduce:animate-none" />
            <span className="relative inline-flex h-3 w-3 rounded-full bg-danger" />
          </span>
          <span className="font-mono text-sm tabular-nums" role="timer" aria-live="off">
            0:{String(state.seconds).padStart(2, "0")} / 1:00
          </span>
          <span className="sr-only" aria-live="polite">
            Gravando
          </span>
          <button type="button" onClick={stop} className="ml-auto rounded-lg bg-danger px-4 py-2 font-medium text-bg">
            Parar
          </button>
        </div>
      )}

      {state.kind === "ready" && (
        <div className="mt-2 space-y-2">
          <audio controls src={state.url} className="w-full" aria-label="Ouvir a gravação antes de enviar" />
          <div className="flex gap-2">
            <button type="button" onClick={send} className="flex-1 rounded-lg bg-accent px-4 py-2 font-medium text-accent-ink">
              Enviar áudio ({state.seconds} s)
            </button>
            <button type="button" onClick={() => setState({ kind: "idle" })} className="rounded-lg border border-line px-4 py-2 text-muted hover:border-accent">
              Descartar
            </button>
          </div>
        </div>
      )}

      {state.kind === "sending" && <p className="mt-2 text-sm text-muted">Enviando…</p>}

      {error && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
