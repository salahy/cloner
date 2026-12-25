# Cloner — Multi-Platform Workflow Recorder & AI Agent Studio

**Record how someone works across desktop apps, web portals, email clients, spreadsheets, and mobile apps — narrate the workflow aloud by voice — answer targeted clarifying questions — and forge an executable, named AI Agent to do the exact job.**

Designed for multi-platform operations teams (such as bank operations analysts switching between Outlook Desktop, Core Banking terminals, Excel reconciliation sheets, compliance portals, and mobile approval companions) as well as everyday desktop and mobile workflows.

---

## Core 4-Stage Studio Pipeline

1. **01 · Capture Studio (Record Screen/Apps + Voice Explanation)**
   - **Live Desktop & Voice**: Capture full screen, specific native app windows (Outlook, Excel, Core Banking terminal, browser), or tabs while speaking through the workflow with live audio waveform visualization, live speech-to-text narration, timestamped step markers, and automatic keyframe extraction.
   - **Mobile & File Upload + Voiceover**: Upload any iOS/Android/desktop `.mp4`, `.webm`, or `.mov` screen recording (auto-extracting keyframes), then record a live voiceover explanation or upload an audio track.
   - **Multi-App Ops Sandbox**: Built-in interactive multi-window workstation (*Outlook Desktop*, *CoreBank Ledger*, *Recon Sheet*, *Compliance Portal*) to demonstrate and capture multi-platform workflows directly in the browser.
   - **Instant Demo Presets**: One-click pre-recorded multi-platform sessions (*Bank Wire Reconciliation*, *Client KYC Onboarding*, *Mobile Expense Approval*) with visual keyframes and playable WAV voice narration.

2. **02 · Multimodal Understanding (Watch + Listen → Structured Workflow)**
   - Fuses visual keyframes, app-switch markers, and spoken explanation into a structured chronological workflow showing **what was seen on screen** alongside **why it was done (voice intent)**.
   - Automatically detects apps/platforms (`desktop.action`, `browser.automate`, `email.read`, `email.send`, `spreadsheet.ops`, `mobile.action`, `fs.read_write`, `http.request`, `llm.reason`, `notify.user`), dynamic variables, estimated time saved, and workflow ambiguities.
   - Supports inline editing, reordering, adding, and removing observed steps.

3. **03 · Clarifying Interview (Ask Questions to the Operator)**
   - Generates targeted clarifying questions grounded in specific gaps from the recording (trigger/schedule, maker-checker approval gates, decision thresholds, edge cases, credentials/access, tone/output format, and agent identity).
   - Supports **push-to-talk Voice Answers**, **1-click suggested chips**, typed answers, and **multi-round follow-up questions** when an answer introduces new branches.

4. **04 · AI Agent Forge, Runner & Exporter**
   - Synthesizes a complete named AI Agent with custom identity, persona, system prompt, trigger/schedule, typed inputs, tool bindings, compliance guardrails, edge-case rules, and an ordered execution blueprint.
   - **Live Execution Console**: Run the agent in **Safe Dry-Run** or **Live Execution** mode with step-by-step traces, artifacts, and **interactive Maker-Checker Human Approval Checkpoints** (pause, inspect drafted email/payload, Approve & Continue or Reject & Halt with an audit note).
   - **5 Export Formats**:
     - Standalone Runnable Node.js Agent Script (`.mjs`)
     - Agent JSON Blueprint (`.json`)
     - MCP Tool Manifest (`.json`)
     - System Prompt + Function-Calling Tool Spec (`.json`)
     - Enterprise Ops SOP & Audit Runbook (`.md`)

---

## Privacy & Pluggable AI Providers

- **Local Built-in Engine (`local_only` default)**: Zero API keys required; works 100% locally/offline with SQLite persistence (`node:sqlite`). Ideal for sensitive banking/enterprise operations.
- **Redacted Cloud Mode (`redacted_cloud`)**: Automatically masks account numbers, IBANs, SSNs, card numbers, and secrets before calling cloud models.
- **Supported Cloud Multimodal Providers**:
  - **Google Gemini** (`gemini-2.5-flash` / `gemini-2.5-pro` — native multimodal vision keyframes + inline voice audio)
  - **OpenAI** (`gpt-4o` Vision + Whisper audio transcription)
  - **Anthropic** (`claude-sonnet-4-5` Vision)

Configure providers, privacy mode, speech language, and optional SMTP email delivery in the **Settings** view or via environment variables (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`).

---

## Project Architecture

```text
cloner/
├── shared/     # Shared TypeScript domain models (@cloner/shared)
├── server/     # Express + TypeScript + node:sqlite backend, AI pipeline, runner & exporter
├── web/        # React + Vite + Vanilla CSS Warm Industrial Studio UI & installable PWA
└── desktop/    # Native Electron Desktop App (window picker, active-app tracking, global hotkeys, floating mini-mode)
```

---

## Quick Start

### 1. Install & Run Web Studio + Backend Server

```bash
npm install
npm --workspace=shared run build
npm run dev
```

- Web Studio UI: `http://localhost:5173`
- Backend API Server: `http://localhost:4100`

### 2. Run Production Build (Single Port)

```bash
npm run build
npm start
```

Serves both the API and built Studio UI on `http://localhost:4100`.

### 3. Run Native Desktop App (Electron — macOS / Windows / Linux)

```bash
npm run build
cd desktop && npm install && npm start
```

Global shortcuts while working inside other desktop apps (Outlook, Excel, Core Banking terminals):
- `Cmd/Ctrl + Shift + R` — Start / Pause Recording
- `Cmd/Ctrl + Shift + M` — Mark Step & Capture Active App Context

See [`desktop/README.md`](./desktop/README.md) for packaging native macOS DMG, Windows NSIS, and Linux AppImage installers.

### 4. Run Automated Tests & Typechecks

```bash
npm run typecheck
npm test
```
