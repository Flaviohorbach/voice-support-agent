# Voice support agent

**A customer sends a voice note, the store answers in text and in voice.** Whisper transcribes it (Gemini takes over if Whisper fails), a model labels it, and code decides what happens: answer on its own, open a Trello card for the team, or alert someone right away. The answer goes back as text and, for voice notes, as speech from ElevenLabs. The customer's recording is deleted as soon as it becomes text.

Built on the [support triage workflow](https://github.com/Flaviohorbach/support-triage-workflow) (project 9 of a 12-project AI engineering track), whose queue, retries and failure queue it keeps. The interface is in Portuguese. The store is fictional.

**[Live demo](https://atendimento-voz-demo.vercel.app)** · Telegram bot: [@AtendimentoVozDemo_bot](https://t.me/AtendimentoVozDemo_bot): send it a voice note.

A real 9-second complaint in production, from the panel's timeline:

| Step | After the voice note arrived |
| --- | --- |
| Transcribed by Whisper, recording deleted | 1.2 s |
| Labeled "serious complaint, urgent" | 1.9 s |
| Text reply on Telegram | **2.2 s** |
| Spoken reply on Telegram (12 s of audio) | 3.8 s |
| Trello card on top, team alerted | 4.5 s |

## How a voice note flows

```mermaid
flowchart LR
  T[Telegram voice note<br/>or panel microphone] --> Q[(Queue in Postgres)]
  Q --> W[Whisper on Groq]
  W -->|fails| G[Gemini]
  W --> X[Transcript · recording deleted]
  G --> X
  X --> C[Model labels it]
  C --> D{Rules in code}
  D --> R[Text reply]
  R --> V[Same reply, spoken<br/>ElevenLabs]
  D --> K[Trello card · urgent alert]
```

- **The webhook stores, the worker works.** Telegram only waits a few seconds for a 200, so the webhook saves the voice note's `file_id` and answers; downloading and transcribing happen in the queue.
- **After transcription, a voice note is a text message.** The same labels, rules and retries apply. A retry never downloads or transcribes again: each finished step is recorded.
- **The voice is optional.** The text reply is sent first. If ElevenLabs fails or the daily limit is reached, the step is recorded as skipped and the message still finishes: the customer already has the answer.
- **No generated sentence is spoken.** Replies are templates, so the voice can only say what the store wrote. Protocol codes are spelled out ("3 F 9 A…"), since a voice model reads "3F9A" as a number.
- **No speech, no guess.** An empty transcript gets a request to repeat, without calling the model.

## Does it work?

The 30 labeled messages from project 9, read aloud ([script](scripts/voice-clips.ps1), [results](eval/voice-results.synthetic.json)). Each transcript is scored by **word error rate** against the written message, and by whether the triage ends the same as for the written text.

| Transcriber | Word error rate | Exact transcripts | Same triage | Median time |
| --- | --- | --- | --- | --- |
| Whisper (Groq) | 3.9% | 24 of 30 | 29 of 30 | **0.4 s** |
| Gemini | 3.3% | 22 of 30 | **30 of 30** | 3.1 s |

Whisper is the first choice for speed: seven times faster, and close enough in accuracy. Gemini stays as the backup.

**What the numbers hide:**

- **Most "errors" are spoken forms.** "pra" came back as "para" and "5" as "cinco"; the message written with typos came back as it was spoken. The metric counts them, the triage does not care, and they stay in the score rather than being normalized away.
- **Speech has no question marks.** The one triage Whisper changed was "Esse fone tem cancelamento de ruído?", which came back with a period: the synthetic voice does not raise its pitch at the end. The model still reads it as a question, but the keyword fallback looks for "?", so it labeled it "outro". It still reached the team, but a fallback built for text is weaker on speech.
- **The free tier allows 20 transcriptions a minute** on Groq. The evaluation paces itself; in the app, a 429 is a queue retry, and Gemini covers it meanwhile.
- **A synthetic voice is the easy case.** These clips are a clean Windows voice, with no noise or accent. Real recordings go in `eval/audio/real/` and are scored the same way (`npm run eval:voice -- --set=real`).
- **One clip failed** on the first run because Gemini was overloaded; the run is resumable and the retry passed. In the app, the same failure becomes a queue retry.

## Privacy and security

- **A voice is personal data (LGPD).** Telegram recordings are never stored; panel recordings are kept only until transcribed. Transcripts follow the project's 7-day retention.
- **Spoken prompt injection is still prompt injection.** The transcriber is told to transcribe, not obey; the classifier that reads the transcript only returns a label; and every reply is a template.
- **Keys stay on the server,** the webhook checks Telegram's secret token in constant time, and voice notes over 60 s are refused before download.

## Free tier, on purpose

| Service | Free plan | How it is protected |
| --- | --- | --- |
| Whisper on Groq | rate-limited, no card | Gemini as backup |
| ElevenLabs | 10,000 characters a month | `DAILY_VOICE_LIMIT` (20 spoken replies a day); the Flash model costs half |
| Gemini | per-model daily quota | model fallback chain; keywords when it runs out |

## Run it

Requires Node 22 or later and a free [Gemini API key](https://aistudio.google.com/apikey). Groq and ElevenLabs keys are optional.

```bash
npm install
cp .env.example .env.local   # GEMINI_API_KEY, and optionally GROQ_API_KEY and ELEVENLABS_API_KEY
npm run dev                  # the panel has a microphone button
```

```bash
npm test                     # 45 tests, offline: fake transcriber, voice and channels
npm run eval:voice           # speech-to-text on the 30 clips, every transcriber with a key
npm run eval:clips           # regenerate the clips (Windows)
```

For Telegram, Trello and the n8n version, see [project 9](https://github.com/Flaviohorbach/support-triage-workflow#run-it): the setup is the same.

## Limits

- **Browsers record WebM,** which Whisper accepts and Gemini may not. When Whisper is down, a panel recording can fail where a Telegram note (OGG) would not.
- **At least once on Telegram,** as in project 9: if the process dies between sending and recording, the customer may get a reply twice.
- **The panel is public** and plays the spoken replies; recordings are never served.

## Built with AI

Written with a coding agent. [`docs/AI-LOG.md`](docs/AI-LOG.md) records what it got wrong, and [`docs/CONCEITOS.md`](docs/CONCEITOS.md) is a study guide in Portuguese.

## License

MIT.
