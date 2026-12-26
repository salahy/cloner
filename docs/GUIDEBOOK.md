# Echoform — Complete Illustrated System & Operations Guidebook

**Suite:** **Echoform Capture** (`/capture`) + **Echoform Workforce** (`/workforce`) + **Electron Desktop** (`desktop/`)  
**Repository:** `https://github.com/salahy/cloner`

---

## Chapter 1 · System Architecture & Dual-App Model

Echoform enforces **zero-trust separation** between **observing** a human operator and **executing** production actions:

```mermaid
flowchart LR
  subgraph Capture["App 1: Echoform Capture (Read-Only)"]
    REC["Screen + Mic + Hotkeys\n(Any Desktop / Excel / .exe / Mobile)"]
    UIA["Windows UIA Focus & Auto-Keyframes\n(Process Name + Control Label)"]
    PG["On-Device Privacy Guard\n(PII Redaction + Window Blocklist)"]
    INT["Stage 2 Understand &\nStage 3 Clarifying Interview"]
    REC --> PG
    UIA --> PG
    PG --> INT
  end

  subgraph Handoff["Signed Handoff"]
    PKG["SHA-256 Redacted Package\n(Zero Credentials Attached)"]
  end

  subgraph Workforce["App 2: Echoform Workforce (Execution & Admin)"]
    FORGE["Agent Forge & Visual DAG\n(All 8 AI Agent Archetypes)"]
    POLICY["Four-Eyes Maker-Checker\n& Policy-as-Code Gatekeeper"]
    API["Headless API / MCP / RAG /\n64 MB worker_threads Sandbox"]
    TWIN["Twin-Cursor Click-Through Overlay\n(Background UIA + 40ms Fallback)"]
    AUD["SHA-256 Hash-Chained Ledger\n+ SIEM Webhook Stream"]
    FORGE --> POLICY
    POLICY --> API
    POLICY --> TWIN
    API --> AUD
    TWIN --> AUD
  end

  INT --> PKG --> FORGE
```

- **App 1 (`Echoform Capture`)**: Holds **zero production credentials** and **zero execution privileges**. Safe to deploy on operations analysts' laptops.
- **App 2 (`Echoform Workforce`)**: Mounts Vault-backed connectors, enforces Four-Eyes dual control, dispatches headless API/MCP steps at millisecond speed, and executes thick-client desktop UI automation through a transparent click-through second AI cursor overlay.

---

## Chapter 2 · Installation & Launching Echoform

> **Prerequisite:** Node.js **22.5+** (uses Node's built-in `node:sqlite`).

### A. Local Full-Stack Studio (Windows, macOS, Linux)
```powershell
git clone https://github.com/salahy/cloner.git
cd cloner
npm install
npm run build
npm start
```
- **Echoform Capture:** `http://localhost:4100/capture`
- **Echoform Workforce & Admin Portal:** `http://localhost:4100/workforce`
- **Health & Kubernetes Probes:** `/api/live`, `/api/ready`, `/api/health`

### B. Native Electron Desktop Apps (Workstation Tracking + Twin-Cursor Overlay)
```powershell
cd desktop
npm install
cd ..

npm run desktop:capture        # App 1: Capture + Win32/UIA tracking + global hotkeys + Mini-HUD
npm run desktop:twin-demo      # Full-screen transparent 3-agent second-cursor demo (mouse untouched)
npm run desktop:workforce      # App 2: Workforce desktop console (safe acknowledgement mode)
npm run desktop:workforce:live # App 2: Workforce + OPT-IN zero-hijack Windows Twin-Cursor UIA worker
```

### C. Production Docker Deployment
```bash
cp .env.example .env
# Set ECHOFORM_MASTER_KEY, ECHOFORM_AUTH_MODE=enforced, and optional OIDC / Vault / SMTP keys
docker compose up -d --build
```
- Multi-stage non-root `Dockerfile`, `docker-compose.yml`, `/api/live` & `/api/ready` probes, and multi-node **PostgreSQL 17 + Row-Level Security schema** (`../server/db/postgres-schema.sql`).

---

## Chapter 3 · App 1: Echoform Capture (Recording Desktop Apps & Voice)

1. Open **Echoform Capture** (`/capture` or `npm run desktop:capture`).
2. Choose one of 3 capture modes:
   - **Live Desktop & Voice** — records your real monitor/windows and live microphone narration via `getDisplayMedia` + `getUserMedia`.
   - **Mobile / File Upload + Voiceover** — upload an iOS/Android/desktop `.mp4`/`.webm`/`.mov` recording; Echoform extracts scene-aware keyframes automatically.
   - **Multi-App Ops Sandbox** — built-in 5-app practice workstation (`Outlook Desktop`, `CoreBank Ledger`, `Recon Sheet (Excel)`, `LoanDeskPro.exe`, `Compliance Portal`).
3. Verify the **On-Device Privacy Guard** bar shows `PII Redaction: Active` and your sensitive-window auto-pause blocklist (`1Password`, `KeePassXC`, `Windows Hello`, `SWIFT HSM Token`, `CyberArk PAM`).
4. Click **Record Screen & Voice** (or press **`Ctrl+Shift+R`**). While working across Excel, custom `.exe` apps, File Explorer, terminals, or browsers:
   - Visual scene changes automatically snap JPEG keyframes every `900 ms` check window.
   - Press **`Ctrl+Shift+M`** to stamp an explicit step marker with the active Windows `.exe` process name, window title, and focused UI Automation control.
   - **Voice Transcription Note:** **Chrome/Edge** transcribe speech live word-by-word via Web Speech API. Inside **Electron Desktop**, your real mic audio file still records and automatically transcribes server-side via **OpenAI Whisper** or **Gemini** during Stage 2 `/analyze` whenever an API key is configured (`redacted_cloud` / `standard_cloud`).
5. Click **Stop**, then click **Understand Recording**.

![App 1 — Echoform Capture Studio & LoanDeskPro.exe Sandbox](./screenshots/01-capture-studio-sandbox.png)

---

## Chapter 4 · Multimodal Understanding, Clarifying Interview & Signed Handoff

### Stage 2 — Multimodal Understanding
Echoform fuses your visual keyframes, audio/transcript timeline, Excel sheet/formula cues, hotkeys (`Ctrl+C`, `Ctrl+V`, `Ctrl+P`, `Alt+S`), and native `.exe` names into an editable step list with detected automation badges (`Excel COM/Graph`, `Custom Desktop App`, `Windows UIA`).

![Stage 2 — Full-Desktop Multimodal Understanding](./screenshots/02-multimodal-understanding.png)

### Stage 3 — Clarifying Interview & SHA-256 Handoff
Before forging an agent, Echoform asks recording-grounded clarifying questions — quoting exactly what you said in **"Why I'm Asking"** — to lock down schedules, thresholds, Maker-Checker gates, recipients, and exception handling. Answer by clicking quick-option chips, typing, or clicking **Voice Answer** (push-to-talk mic). At **`100% Ready`**, click **Hand Off to Echoform Workforce** to seal a **SHA-256 redacted handoff package** with zero credentials attached.

![Stage 3 — Clarifying Interview & Signed Redacted Handoff](./screenshots/03-interview-handoff.png)

---

## Chapter 5 · App 2: Echoform Workforce (8 Agent Archetypes, Visual DAGs & RAG Copilot)

Open **Echoform Workforce** (`/workforce`). Either forge an agent from the **Handoff Intake** queue or click **Create Any AI Agent Archetype (8 Types)** to spin up any class of AI agent directly:

| # | Agent Archetype | Core Capabilities | Primary Use Case |
| --- | --- | --- | --- |
| 1 | **Workflow Ops** | `email.read`, `desktop.action`, `spreadsheet.ops`, `browser.automate`, `email.send` | Cross-app banking, treasury & credit operations with Four-Eyes approvals |
| 2 | **Autonomous ReAct** | `llm.reason`, `knowledge.search`, `http.request`, `memory.ops`, `notify.user` | Goal-driven multi-step investigation & decisioning loops |
| 3 | **Enterprise RAG Copilot** | `knowledge.search`, `memory.ops`, `llm.reason` | Policy/SOP Q&A with BM25 relevance-scored citations & persistent memory |
| 4 | **Live Browser (Playwright)** | `browser.automate`, `llm.reason`, `code.transform`, `notify.user` | SSRF-guarded portal extraction & web automation |
| 5 | **Data & Recon Analyst** | `spreadsheet.ops`, `code.transform`, `fs.read_write` | CSV/Excel reconciliation & 64 MB `worker_threads`-isolated JS transforms |
| 6 | **Universal MCP Tool Agent** | `mcp.call`, `llm.reason`, `notify.user` | Real JSON-RPC 2.0 `tools/list` + `tools/call` MCP server specialist |
| 7 | **Multi-Agent Supervisor** | `agent.delegate`, `llm.reason`, `notify.user` | Orchestrates child Echoform agents with cycle/depth guards |
| 8 | **Desktop / VDI Worker** | `desktop.action`, `mobile.action` | Queues structured `# ECHOFORM_RPA_SPEC:` jobs for Windows UIA / Twin-Cursor workers |

![Universal AI Agent Creator — All 8 Archetypes](./screenshots/04-eight-archetype-creator.png)

### Visual Branching Execution DAG Blueprint
Every forged agent exposes a **7-tab Dossier** (`Overview & Blueprint`, `Chat & Copilot`, `Knowledge & Memory`, `Triggers & Webhooks`, `Run & Test Console`, `System Prompt & Specs`, `Export & Deploy (5 formats: JSON, Node.js, MCP Tool, Prompt Spec, Ops SOP Markdown)`), lifecycle promotion gates (`Draft → Staging → Production`), live Vault-bound tools, typed inputs, and a visual **Execution Topology DAG** ending at `SHA-256 WORM Log + SIEM Export`.

![Forged Agent Dossier & Visual Branching Execution DAG Blueprint](./screenshots/05-agent-blueprint-dag.png)

### Interactive RAG Policy Copilot & Long-Term Memory
Inside **Chat & Copilot**, agents answer questions grounded in uploaded SOPs/CSVs via BM25 retrieval with clickable **Knowledge Citations**, trigger live blueprint runs, and persist rules automatically into **Long-Term Memory**.

![Interactive RAG Policy Copilot with BM25 Citations & Memory](./screenshots/09-rag-policy-copilot.png)

---

## Chapter 6 · Executing Agents: Four-Eyes Approvals & Twin-Cursor / Skydive Co-Working

### Four-Eyes Maker-Checker Separation of Duties
When a run reaches a high-risk or threshold-gated step (`>= $25,000`), execution **pauses cleanly** in the **Run & Test Console** and appears in the central **Approval Queue**. A Maker (`Maya Chen`) **cannot self-approve** — the backend enforces `403` and logs violations into the audit chain. Switch to (or sign in as) an independent Checker (`David Alvarez`) or Admin (`Nadia Khoury`) to inspect the exact pending payload (`# ECHOFORM_RPA_SPEC:`) and click **Approve & Continue** or **Reject & Halt**.

![Four-Eyes Maker-Checker Approval Checkpoint](./screenshots/06-four-eyes-approval-gate.png)

### Twin-Cursor & Skydive Co-Working Stage (Second AI Mouse — Zero Hijack)
Echoform uses the same overlay architecture as **OpenAI Skydive**, **TwinCursor**, and **Cua Driver**:
- **Web Stage Controls:** Toggle **`Act (Zero-Steal UIA)`** vs. **`Guide / Point`** (teaching callouts without clicking), switch speeds (**`Deliberate` / `Balanced` / `Fast`**), hover over the canvas to verify **`Your Mouse (Free & Unblocked)`**, or click **`3-Agent Twin-Cursor Demo`** to watch 3 named colored AI cursors work simultaneously across `LoanDeskPro.exe`, `Pricing_Model_Q4.xlsm`, and `CoreBank Terminal`.
- **Real Full-Screen Windows Overlay (`../desktop/overlay.html` + `../desktop/main.js`):**
  - **Phase A** locates the target window + UIA `BoundingRectangle` and glides the transparent click-through AI cursor overlay without moving your hardware mouse.
  - **Phase B** invokes background UIA (`InvokePattern`, `ValuePattern`, `TogglePattern`, `SelectionItemPattern`) with **0 physical mouse steal** — falling back to a `<40 ms` idle-gap micro-slice borrow & immediate restore only when a legacy control has no UIA pattern.
  - Press **`Ctrl+Shift+X`** anytime as the instant emergency kill-switch.

![3-Agent Twin-Cursor & Skydive Co-Working Stage](./screenshots/07-twin-cursor-3-agent-demo.png)

### Completed Live Run & Desktop/VDI Worker Queue
Non-CoreBank thick-client desktop steps enqueue persistent `DesktopWorkerJob` records directly into SQLite (`queued → claimed → completed | failed`), automatically picked up every `1.5s` by `npm run desktop:workforce:live`.

![Completed Live Run & Desktop/VDI Worker Queue](./screenshots/08-live-run-worker-queue.png)

---

## Chapter 7 · Admin Portal: Live Bank Systems, MCP Connectors, Security & Audit Trail

### Live Connected Bank Systems Monitor (Meridian Bank Wire Ops Scenario)
Watch live stateful backend mutations happen across **Enterprise Mail** (`Inbox` / `Sent Outbox`), **CoreBank Nostro Ledger** (`WR-88412`: `UNRECONCILED → HOLD_PLACED`), **Treasury Excel Recon Workbook**, and **Compliance Case Portal** (`EXC-2026-BB33`).

![Live Connected Bank Systems Monitor](./screenshots/10-live-bank-systems.png)

![Enterprise Mail Sent Outbox — Agent-Dispatched Escalation Email](./screenshots/11-enterprise-mail-outbox.png)

### Connectors Hub & Live MCP Registry
Administer all **7 pre-configured connectors** (plus custom JSON-RPC 2.0 MCP servers), test connectivity, run live `tools/list` discovery and `tools/call` execution, mount **HashiCorp Vault KV v2** paths (`vault://<mount>/<path>`), and enforce risk tiers, rate limits, and egress domain allowlists.

![Connectors Hub & Live MCP Registry](./screenshots/12-connectors-hub-mcp.png)

### Security, SSO, Vault & Live Production Readiness Audit (`97% Enterprise Ready`)
Manage `scrypt` RBAC users, OIDC/Entra ID/Okta SSO (`/api/auth/oidc/*`), Vault address, retention windows, SIEM export target, sensitive-window blocklist, and 5 deterministic Policy-as-Code rules. The live scorecard checks AES-256-GCM encryption, SSRF DNS/IPv6 protection, SHA-256 ledger integrity, Four-Eyes enforcement, MCP runtime, **64 MB `worker_threads` heap-isolated sandbox**, Cron/HMAC webhooks, and container health probes.

![Security & Policy Live Production Readiness Audit — 97% Enterprise Ready](./screenshots/13-security-readiness-audit.png)

### Immutable Hash-Chained Audit Trail
Every capture handoff, agent build, policy edit, approval decision, failed login, and live bank mutation is linked sequentially with SHA-256 hashes. Click **Verify Hash Chain Integrity** at any time to confirm zero tampering, or export directly as **SIEM JSON** / **CSV**.

![Immutable Hash-Chained Audit Trail — Verified SHA-256 Chain](./screenshots/14-audit-trail-sha256.png)

---

## Chapter 8 · Operator Reference & Real-Life Windows Test Checklist

### Demo RBAC Accounts (`demo_hybrid` password: `EchoformDemo2026!`)
| Email | Name | Role | Permissions |
| --- | --- | --- | --- |
| `maya.chen@meridianbank.internal` | Maya Chen | `maker` | Record, interview, handoff, forge, launch runs (cannot self-approve) |
| `david.alvarez@meridianbank.internal` | David Alvarez | `checker` | Approve/reject dual-control checkpoints & promote agents |
| `nadia.khoury@meridianbank.internal` | Nadia Khoury | `admin` | Full control of Connectors, Policies, Security, SSO, Vault & Users |
| `robert.patel@meridianbank.internal` | Robert Patel | `auditor` | Read-only access to all logs, runs & SHA-256 verification (all writes blocked) |

### Global OS Hotkeys (Electron Desktop)
| Hotkey | Action |
| --- | --- |
| `Ctrl+Shift+R` (`Cmd+Shift+R`) | Start / stop recording in Echoform Capture |
| `Ctrl+Shift+M` (`Cmd+Shift+M`) | Mark step with active OS window, `.exe` process & UIA control label |
| `Ctrl+Shift+X` (`Cmd+Shift+X`) | **Emergency kill-switch** — immediately disarms live Windows UIA execution & hides all AI cursors |

### Verification & Real-Life Windows Test Playbook (`C:\Users\salah\cloner`)
```powershell
cd C:\Users\salah\cloner
git pull origin main
npm install

# Auto-builds workspaces and installs/bootstraps Electron via desktop/ensure-electron.js on first run!
# 1. Verify full-screen transparent second AI cursor overlay (mouse stays free!)
npm run desktop:twin-demo

# 2. Record your real desktop app + voice (or use Chrome/Edge at http://localhost:4100/capture for built-in STT)
npm run desktop:capture

# 3. Forge agent in Workforce, preview in Run & Test Console (Act vs Guide/Point), then run live UIA worker:
npm run desktop:workforce:live

# 4. Optional: start control plane in strict 100% (9/9 PASS) enforced cookie-auth mode:
npm run start:enforced
```

### Final Verification Baseline
- `npm run typecheck` (`shared`, `server`, `web`): **0 errors**
- `oxlint` (`web/src`, `server/src`, `shared/src` — 61 files): **0 warnings, 0 errors**
- `node --check desktop/{main,preload,overlayPreload,ensure-electron}.js`: **exit 0**
- `npm run build` (Vite v8.4.6): **0 >500 kB chunk warnings** (6 lazy-loaded Workforce chunks)
- `npm test` (Vitest v5.1.2): **2/2 files, 26/26 integration tests passed** (includes custom Windows `.exe` live UIA spec & `100%` `9/9 PASS` enforced readiness verification)
- `npm audit && npm audit --omit=dev`: **0 vulnerabilities**
- Readiness Scorecard: **`97%` (`8/9 PASS, 1 WARN`)** in local `demo_hybrid` convenience mode → **`100%` (`9/9 PASS`)** when `ECHOFORM_AUTH_MODE=enforced` (`npm run start:enforced`) and `ECHOFORM_MASTER_KEY` are set.
- External items only for bank cluster go-live: populate real `.env` secrets (OIDC IdP, Vault, SMTP, VPC LLM keys), sign Electron installers, and swap SQLite for `server/db/postgres-schema.sql` (+ Temporal.io for multi-node HA).
