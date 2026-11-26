# AI log: what the agent got wrong

Built with a coding agent (Claude Code), on top of [project 9](https://github.com/Flaviohorbach/support-triage-workflow), whose log covers the queue and the channels. These happened while adding voice.

### 1. A copied environment file pointing at the live bot

The new repository started as a copy of project 9, `.env.local` included, with the token of the bot that is live in production. Running the new code locally could have answered real users of the old demo. **Caught by:** listing the copied variables before the first run. **Fix:** the Telegram values were cleared; the new project gets its own bot.

### 2. A button unreadable in dark mode

The recorder's stop button used white text on the theme's red. In dark mode that red is light pink, so the label almost disappeared. **Caught by:** reading the theme's colors before committing. **Fix:** the text uses the page background color, which contrasts in both themes.

### 3. A score that looked worse than the transcripts

The first evaluation reported 8 of 30 transcripts with errors. Reading them, most were "pra" written as "para" and numbers written out, which change nothing for the triage. **Caught by:** reading the transcripts instead of the score. **Fix:** none to the metric, on purpose; the README explains it, and a second measure, "same triage", says whether the errors mattered.

## What needed a human

- Choosing a new repository and Whisper with Gemini as backup.
- Creating the Groq and ElevenLabs accounts, the Telegram bot, the Vercel project and the database.
- Recording real voice notes for the evaluation.
