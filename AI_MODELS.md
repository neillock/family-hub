# AI Model Usage — Family Hub

This file tracks all AI models called by **Family Hub**, their code locations, purposes, cost controls, and estimated per-1k-token pricing.

## Active Models

| Service / Feature | Model Name | File Location | Purpose | Estimated Cost (per 1k tokens) |
| --- | --- | --- | --- | --- |
| Family Hub Chat & Home Control (Default / Fast Mode) | `gemini-3.5-flash-lite` | `server/gemini.js:5`, `server/gemini.js:550` | Default ultra-low-cost engine for everyday family questions and tool-calling commands (Calendar lookup & invites, Tapo/Kasa Lights & Rooms, Sonos & Spotify playback, dashboard navigation). | Input: ~\$0.00010 / 1k tokens<br>Output: ~\$0.00040 / 1k tokens |
| Push-to-Talk Voice Transcription | `gemini-3.5-flash-lite` | `server/gemini.js:685` | Transcribes short Push-to-Talk audio clips (`audio/webm`, `audio/mp4`, `audio/wav`, max 3 MB) into UK English commands before routing into the chat pipeline. Spoken replies use free on-device browser speech (`window.speechSynthesis`). | Input: ~\$0.00010 / 1k tokens (~25–150 tokens/clip)<br>Output: ~\$0.00040 / 1k tokens |
| Family Hub Chat — Complex Planning (Smart Mode / Auto Escalation) | `gemini-4-hydrogen` | `server/gemini.js:6`, `server/gemini.js:550` | Used only when the user selects **Smart** mode or sends a complex multi-step planning/reasoning request in **Auto** mode. | Input: ~\$0.00050 / 1k tokens<br>Output: ~\$0.00200 / 1k tokens |

## Cost Guardrails (`server/gemini.js` & `server/index.js`)

- **Daily Request Cap:** Defaults to `80` requests/day (editable in Phone Settings → Gemini Assistant & Spend Cap, or via `GEMINI_DAILY_LIMIT` in `.env`).
- **Daily Token Budget:** Defaults to `250,000` combined input + output tokens/day (`ai_usage` SQLite table).
- **Output Cap:** `max_output_tokens: 512` per response.
- **Tool Loop Cap:** Maximum `3` tool-call rounds per user turn.
- **Conversation Window Cap:** Maximum `6` turns per interaction chain (resets automatically after 30 minutes idle or via **New Chat**).
- **Rate Limit:** Maximum `20` chat requests/minute (`server/index.js`), strictly behind authenticated session + CSRF.
