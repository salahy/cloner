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
    API["Headless API / MCP / RAG /\nNode --permission Sandbox"]
    TWIN["Twin-Cursor Click-Through Overlay\n(Warm PS Host + UIA + 20s Heartbeat)"]
    DATA["PostgreSQL 17 HA (RLS) / SQLite\n+ Optional Redis RESP2 Store"]
    AUD["HMAC-SHA256 Hash-Chained Ledger\n+ Signed Cold Archive + SIEM"]
    FORGE --> POLICY
    POLICY --> API
    POLICY --> TWIN
    API --> DATA
    TWIN --> DATA
    API --> AUD
    TWIN --> AUD
  end

  INT --> PKG --> FORGE
```

- **App 1 (`Echoform Capture`)**: Holds **zero production credentials** and **zero execution privileges**. Safe to deploy on operations analysts' laptops.
- **App 2 (`Echoform Workforce`)**: Mounts Vault-backed connectors, enforces Four-Eyes dual control, dispatches headless API/MCP steps at millisecond speed, backs multi-node clusters with PostgreSQL 17 RLS + Redis RESP2, and executes thick-client desktop UI automation through a transparent click-through second AI cursor overlay authenticated via scoped `efw_...` Worker API tokens.

---

## Chapter 2 · Installation & Launching Echoform

> **Prerequisite:** Node.js **22.5+** (uses Node's built-in `node:sqlite` for local mode and `--permission` for child-process sandboxing; optional PostgreSQL 17 + Redis 7 for multi-node HA).

### A. Local Full-Stack Studio (Windows, macOS, Linux)
```powershell
git clone https://github.com/salahy/cloner.git
cd cloner
npm install
npm run build
npm start            # local loopback (127.0.0.1) demo_hybrid mode for workstation evaluation
```
- **Echoform Capture:** `http://127.0.0.1:4100/capture`
- **Echoform Workforce & Admin Portal:** `http://127.0.0.1:4100/workforce`
- **Health & Kubernetes Probes:** `/api/live`, `/api/ready` (reports `databaseDialect`), `/api/health` (minimal unauthenticated response in `enforced` mode)
- **Fail-Closed Auth Default:** Echoform defaults to `enforced` cookie authentication. `demo_hybrid` is honored **only** when `ECHOFORM_AUTH_MODE=demo_hybrid` is explicitly set **and** `HOST` is bound to loopback (`127.0.0.1` or `::1`) outside `NODE_ENV=production` (handled automatically by `npm run dev`, `npm start`, and `npm run desktop:*`).

### B. Native Electron Desktop Apps (Workstation Tracking + Twin-Cursor Overlay)
```powershell
# First run auto-installs root deps if needed, rebuilds stale dist/, and installs pinned Electron 45.8.2 via npm ci (desktop/package-lock.json)
npm run desktop:capture        # App 1: Capture + warm PowerShell Win32/UIA tracking + global hotkeys + Mini-HUD
npm run desktop:twin-demo      # Full-screen transparent 3-agent second-cursor demo (mouse untouched)
npm run desktop:workforce      # App 2: Workforce desktop console (safe dry-run mode)
npm run desktop:workforce:live # App 2: Workforce + OPT-IN zero-hijack Windows Twin-Cursor UIA worker (supports ECHOFORM_WORKER_TOKEN)
```

### C. Production Docker Deployment (Single-Node & PostgreSQL 17 + Redis 7 HA)
```bash
cp .env.example .env
# Required in production: ECHOFORM_MASTER_KEY (or ECHOFORM_MASTER_KEY_FILE),
# plus ECHOFORM_BOOTSTRAP_ADMIN_EMAIL and ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD (min 12 chars) on first boot.
# Demo accounts (EchoformDemo2026!) are never seeded in enforced mode; first login requires password rotation.
# Optional: DATABASE_URL, REDIS_URL, ECHOFORM_TRUST_PROXY, ECHOFORM_CORS_ORIGINS, OIDC, Vault, SMTP, LLM keys, and retention windows.

# Single-node deployment (SQLite WAL):
docker compose up -d --build

# Multi-node HA deployment (PostgreSQL 17 + Redis 7):
# Set DATABASE_URL=postgres://echoform:<password>@postgres:5432/echoform and REDIS_URL=redis://redis:6379/0 in .env
docker compose --profile ha up -d --build
```
- Hardened multi-stage non-root `Dockerfile` (minimal Alpine runtime image bundling server/shared prod deps and `/app/server/db/postgres-schema.sql`), `docker-compose.yml` (`env_file`, full env passthrough, and optional `--profile ha` `postgres:17-alpine` + `redis:7-alpine` stack), `/api/live` & `/api/ready` probes, live **PostgreSQL 17 HA runtime** (`SqlExecutor`, `FORCE ROW LEVEL SECURITY` + `AS RESTRICTIVE` policies, `pg_advisory_xact_lock` audit sequencing, append-only `audit_logs` triggers), and a **zero-dependency Redis RESP2 store** (`REDIS_URL` with automatic bounded in-memory fallback).

---

## Chapter 3 · App 1: Echoform Capture (Recording Desktop Apps & Voice)

1. Open **Echoform Capture** (`/capture` or `npm run desktop:capture`).
2. Choose one of 3 capture modes:
   - **Live Desktop & Voice** — records your real monitor/windows and live microphone narration via `getDisplayMedia` + `getUserMedia`. Recordings stream continuously in **5 MB chunks** (`/api/sessions/:id/media/chunks/*`) to drain browser RAM during long sessions, with per-chunk retries, automatic `DELETE` cleanup on abort/unmount, and a 2-hour orphan sweeper.
   - **Mobile / File Upload + Voiceover** — upload an iOS/Android/desktop `.mp4`/`.webm`/`.mov` recording (files >4 MB automatically use 5 MB chunked streaming upload with magic-byte validation); Echoform extracts scene-aware keyframes automatically.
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
| 5 | **Data & Recon Analyst** | `spreadsheet.ops`, `code.transform`, `fs.read_write` | CSV/Excel reconciliation & isolated Node `--permission` child-process JS transforms (`env: {}`, 64 MB cap) |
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
- **Real Full-Screen Windows Overlay & Persistent Warm PowerShell Host (`../desktop/overlay.html` + `../desktop/main.js`):**
  - **`PsHostSession`** compiles `EchoformWin32` P/Invoke and loads `.NET UIAutomationClient` once at startup for **sub-second live UIA/SendKeys actions**, priority-queuing live actions ahead of active-window polls and auto-respawning on timeout or crash.
  - **Phase A** locates the target window + UIA `BoundingRectangle` and glides the transparent click-through AI cursor overlay without moving your hardware mouse.
  - **Phase B** invokes background UIA (`InvokePattern`, `ValuePattern`, `TogglePattern`, `SelectionItemPattern`) with **0 physical mouse steal** — falling back to a `<40 ms` idle-gap micro-slice borrow & immediate restore only when a legacy control has no UIA pattern.
  - Press **`Ctrl+Shift+X`** anytime as the instant emergency kill-switch (immediately terminates the persistent PowerShell host + any fallback children, stops active lease heartbeats, and marks in-flight jobs `failed: emergency_stop`).

![3-Agent Twin-Cursor & Skydive Co-Working Stage](./screenshots/07-twin-cursor-3-agent-demo.png)

### Completed Live Run & Desktop/VDI Worker Queue
Non-CoreBank thick-client desktop steps enqueue persistent `DesktopWorkerJob` records directly into SQLite or PostgreSQL 17 (`queued → claimed → completed | failed`), automatically picked up every `1.5s` by `npm run desktop:workforce:live`. Active workers authenticate with a dedicated prefix-scoped **`efw_...` Bearer token** (`ECHOFORM_WORKER_TOKEN`) in `enforced` mode and renew leases every **20 s** via `POST /api/worker/jobs/:id/heartbeat`.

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

### Security, SSO, Worker Tokens, Retention Archive & Live Production Readiness Audit
Manage `scrypt` RBAC users, OIDC/Entra ID/Okta SSO (`/api/auth/oidc/*`), **Desktop Worker API Tokens** (prefix-scoped `efw_...` one-time plaintext issuance + revocation via `/api/admin/worker-tokens`), **Data Retention & HMAC-SHA256 Signed NDJSON Cold Archive** (`/api/admin/retention/status`, `/api/admin/retention/run`), Vault address, SIEM export target, sensitive-window blocklist, and 5 deterministic Policy-as-Code rules. The **15-check live readiness scorecard** verifies AES-256-GCM encryption, enforced auth, dedicated worker API tokens, SSRF DNS/IPv6 protection, HMAC-SHA256 audit chain integrity, Four-Eyes enforcement, data retention & cold archiving, PostgreSQL 17 HA posture, connectors health, MCP runtime + **isolated Node `--permission` child-process sandbox**, Cron/HMAC webhooks, optional Redis RESP2 store, AI/email runtime, worker leases, and Docker deployment probes.

![Security & Policy Live Production Readiness Audit — 97% Enterprise Ready](./screenshots/13-security-readiness-audit.png)

### Immutable Hash-Chained Audit Trail
Every capture handoff, agent build, policy edit, worker token issuance, retention cycle, approval decision, failed login, and live bank mutation is linked sequentially with HMAC-SHA256 hashes (serialized across multi-node PostgreSQL clusters via `pg_advisory_xact_lock` and protected by `BEFORE UPDATE/DELETE/TRUNCATE` triggers). Click **Verify Hash Chain Integrity** at any time to confirm zero tampering, or export directly as **SIEM JSON** / **CSV**.

![Immutable Hash-Chained Audit Trail — Verified SHA-256 Chain](./screenshots/14-audit-trail-sha256.png)

---

## Chapter 8 · Operator Reference & Real-Life Windows Test Checklist

### Demo RBAC Accounts (Local Loopback `demo_hybrid` Mode Only — Password: `EchoformDemo2026!`)
> **Enforced Mode Notice:** Demo accounts are **not** seeded when `ECHOFORM_AUTH_MODE=enforced` (the default). On a fresh database in enforced mode, set `ECHOFORM_BOOTSTRAP_ADMIN_EMAIL` and `ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD` (min 12 chars); the web UI prompts for mandatory password rotation (`POST /api/auth/change-password`) immediately after first sign-in.

| Email | Name | Role | Permissions |
| --- | --- | --- | --- |
| `maya.chen@meridianbank.internal` | Maya Chen | `maker` | Record, interview, handoff, forge, launch runs (cannot self-approve) |
| `david.alvarez@meridianbank.internal` | David Alvarez | `checker` | Approve/reject dual-control checkpoints & promote agents |
| `nadia.khoury@meridianbank.internal` | Nadia Khoury | `admin` | Full control of Connectors, Policies, Worker Tokens, Retention, Security, SSO, Vault & Users (still subject to Four-Eyes ID separation — no self-approval exemption) |
| `robert.patel@meridianbank.internal` | Robert Patel | `auditor` | Read-only access to all logs, runs, worker token metadata, retention status & HMAC-SHA256 verification (all writes blocked) |

### Global OS Hotkeys (Electron Desktop)
| Hotkey | Scope | Action |
| --- | --- | --- |
| `Ctrl+Shift+R` (`Cmd+Shift+R`) | Capture mode | Start / stop recording in Echoform Capture |
| `Ctrl+Shift+M` (`Cmd+Shift+M`) | Capture mode | Mark step with active OS window, `.exe` process & UIA control label |
| `Ctrl+Shift+X` (`Cmd+Shift+X`) | Worker mode | **Emergency kill-switch** — immediately disarms live Windows UIA execution, stops lease heartbeats, kills the persistent PowerShell host + any fallback children, pauses polling, hides all AI cursors, and reports `failed: emergency_stop` |

### Verification & Real-Life Windows Test Playbook (`C:\Users\salah\cloner`)
```powershell
cd C:\Users\salah\cloner
git pull origin main
npm install

# Stop any older Node backend already listening on :4100 before launching so Electron spawns the fresh build!
# First run auto-rebuilds stale workspaces and installs pinned Electron 45.8.2 via npm ci (desktop/package-lock.json):
# 1. Verify full-screen transparent second AI cursor overlay (mouse stays free!)
npm run desktop:twin-demo

# 2. Record your real desktop app + voice (or opt into browser STT in Chrome/Edge at http://127.0.0.1:4100/capture)
npm run desktop:capture

# 3. Forge agent in Workforce, preview in Run & Test Console (Act vs Guide/Point), then run live UIA worker:
#    (In enforced mode, set $env:ECHOFORM_WORKER_TOKEN = "efw_..." from Governance & Security -> Desktop Worker Tokens)
npm run desktop:workforce:live

# 4. Run control plane in strict enforced cookie-auth mode (requires master key in prod + bootstrap admin on empty DB):
$env:ECHOFORM_MASTER_KEY = (node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
$env:ECHOFORM_BOOTSTRAP_ADMIN_EMAIL = "admin@example.com"
$env:ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD = "ChangeMeImmediately!2026"
npm run start:enforced
```
- **Windows Test-Day Notes:**
  - **Side-by-side Capture + Workforce Live:** Both apps use separate `userData` directories (`Echoform Capture` vs `Echoform Workforce`) and mode-scoped hotkeys, so they can run concurrently without profile lock errors or hotkey collisions.
  - **Worker Token Auth & Heartbeats:** When connected to an `enforced` server, set `ECHOFORM_WORKER_TOKEN` (`efw_...`); `desktop/main.js` sends `Authorization: Bearer <token>` exclusively on `/api/worker/jobs*` and renews claimed job leases every 20 seconds via `POST /api/worker/jobs/:id/heartbeat`.
  - **Target Apps & UIPI:** Keep target apps (Excel, Notepad, browsers, `.exe` apps) running at normal (non-Administrator) integrity so Windows UIPI permits UIA/input, and confirm PowerShell runs in `FullLanguage` mode (`$ExecutionContext.SessionState.LanguageMode`).
  - **DPI & Safety Checks:** Per-Monitor V2 DPI scaling aligns overlays at 125%/150%; full app-name matching, matched-window blocklist re-checks, foreground verification, and no blind center-clicks prevent stray input.

### Final Verification Baseline
- `node --check desktop/{main,preload,overlayPreload,ensure-electron}.js`: **PASS (4/4)**
- `npm run typecheck` (`shared`, `server`, `web`): **0 errors**
- `npm run lint` (`oxlint web/src server/src shared/src` — 77 files): **0 warnings, 0 errors**
- `npm run build` (Vite v8.4.6): **0 `>500 kB` chunk warnings**, per-surface CSS splitting (`24.78 kB` / `4.98 kB` gzip initial shell CSS, down 80% from `126.09 kB`; `studio.css` `32.12 kB`, `forge.css` `31.99 kB`, `enterprise.css` `38.26 kB`), main JS `283.10 kB` (`87.30 kB` gzip); Capture & Workforce surfaces lazy-split; zero `server/dist/__tests__` emitted
- `npm test` (Vitest v5.1.2): **9/9 test files across server + web** — server (`4/4` files: `pipeline.test.ts` 13, `securityHardening.test.ts` 12, `backendHardening.test.ts` 10, `postgresHa.test.ts` 1 unit + 1 live-PG skipped when `TEST_DATABASE_URL` unset -> 36 passed, 1 skipped) + web (`5/5` files, 24/24 passed: `authBootstrap`, `demoSecurityBoundaries`, `captureStudio`, `agentForge`, `governanceSecurity`) = **60 passed** default; plus live `postgres:17-alpine` HA E2E (`TEST_DATABASE_URL=... npx --workspace=server vitest run src/__tests__/postgresHa.test.ts`: **2/2 passed** -> **61/61 total**)
- `npm run audit:all` & `npm audit --omit=dev`: **0 vulnerabilities** across root workspaces and `desktop/` (pinned Electron `45.8.2` + `desktop/package-lock.json`)
- `docker compose config --quiet && docker compose --profile ha config --quiet`: **PASS** (validated both single-node and PostgreSQL 17 + Redis 7 HA Compose profiles, non-root `node` container with `/app/server/db/postgres-schema.sql`, healthy `/api/ready` reporting `databaseDialect`, and clean `SIGTERM` exit 0)
- **Production Readiness Scorecard (15 checks):** Checks AES-256-GCM env key, enforced auth mode, dedicated worker API tokens, live SSRF self-probe, HMAC-SHA256 audit chain integrity, Four-Eyes policy, data retention & HMAC cold archive, PostgreSQL 17 HA posture, connectors health, MCP engine & isolated `--permission` sandbox, cron scheduler & HMAC webhooks, optional Redis distributed store, AI/email runtime, worker/run health, and Docker deployment kit.
- **External environment prerequisites for multi-node bank cluster go-live:** populate production secrets (OIDC IdP, KMS/Vault, SMTP, VPC LLM keys, managed PostgreSQL 17 & Redis credentials) and code-sign Electron desktop installers with your enterprise certificate.
