# Echoform — Observe the Craft. Deploy the Operator.

**Production-Ready, Dual-App Enterprise Workflow Capture & Universal AI Agent Platform** — capable of turning recorded human desktop/mobile work OR direct templates into **all 8 classes of AI Agents** with AES-256-GCM secret encryption, signed authentication & Four-Eyes RBAC, live MCP JSON-RPC tool discovery, RAG Knowledge Bases, persistent Long-Term Memory, Conversational Agent Chat, Cron scheduling, HMAC-SHA256 webhooks, and a tamper-evident SHA-256 audit chain.

---

## Two Dedicated Applications, One Enterprise Control Plane

### App 1 · Echoform Capture (`/capture` + `npm run desktop:capture`)
- Read-only workstation & mobile workflow recorder (**zero production credentials, zero execution privileges**).
- Captures multi-app desktop screens/windows, mobile/file uploads, live voice narration, and active-app switches across Outlook, Core Banking terminals, Excel, web portals, and mobile apps.
- Enforces **On-Device Privacy Guard** (PII redaction + Sensitive-Window Blocklist for 1Password, KeePassXC, Windows Hello, SWIFT HSM Token, CyberArk PAM).
- Runs a **Clarifying Voice/Text Interview** and publishes a signed **SHA-256 Redacted Handoff Package** into Echoform Workforce.

### App 2 · Echoform Workforce (`/workforce` + `npm run desktop:workforce`)
- **All 8 Universal AI Agent Archetypes** (record from Capture OR launch directly from the 8-archetype catalog):
  1. **Multi-App Bank & Ops Workflow Agent** (`email.read`, `desktop.action`, `spreadsheet.ops`, `browser.automate`, `email.send`)
  2. **Autonomous Goal & ReAct Reasoning Agent** (`llm.reason`, `knowledge.search`, `http.request`, `memory.ops`, `notify.user`)
  3. **Enterprise Policy & Knowledge Copilot (RAG)** (`knowledge.search`, `memory.ops`, `llm.reason` + interactive **Agent Chat** with BM25 citations)
  4. **Live Headless Browser Automation Agent** (`browser.automate` with SSRF & domain allowlists + Playwright/DOM extraction)
  5. **Sandboxed Data & Reconciliation Analyst** (`spreadsheet.ops`, isolated `node:vm` `code.transform` with 500ms timeout, `fs.read_write`)
  6. **Universal MCP Tool-Calling Specialist** (real **Model Context Protocol JSON-RPC 2.0 client** supporting live `tools/list` discovery and `tools/call` invocation, plus a built-in live banking MCP server at `/api/mcp/demo`)
  7. **Multi-Agent Orchestrator & Supervisor** (`agent.delegate` delegating sub-tasks to child Echoform agents with recursion depth protection)
  8. **Desktop UIA / VDI & Mobile Worker Agent** (`desktop.action`, `mobile.action`, plus SQLite **Desktop Worker Job Queue** at `/api/worker/jobs`)
- **Admin & Connectors Hub**: Manage 7 pre-configured enterprise connectors + register custom MCP servers, test live connections, discover & invoke MCP tools live, and manage Vault secret paths, domain allowlists, and rate limits.
- **Autonomous Triggers**: Real in-process **5-field Cron Scheduler** + **HMAC-SHA256 Signed Inbound Webhooks** (`POST /api/webhooks/:agentId`).
- **Production Security & Governance**:
  - **AES-256-GCM Encryption at Rest** for API keys, SMTP passwords, connector secrets, and webhook signing secrets (`ECHOFORM_MASTER_KEY`).
  - **Real `scrypt` Password Auth & Signed `HttpOnly` Sessions** (`/api/auth/login`, `/api/admin/users`, `ECHOFORM_AUTH_MODE=enforced` for strict production lock-down).
  - **Four-Eyes Separation of Duties** (Makers cannot self-approve dual-control checkpoints or Production promotions).
  - **Policy-as-Code Deterministic Guardrails**, **SSRF Outbound Guard**, **HTTP Security Headers**, **Rate Limiting**, **Live Production Readiness Scorecard**, and **SHA-256 Hash-Chained Audit Trail** with SIEM export.
- **Real Live Bank-Ops Scenario (`Meridian Bank Cross-Border Wire Ops`)**: Stateful live backend systems (Enterprise Mail Inbox/Outbox, CoreBank Nostro Ledger, Excel Recon Workbook, Compliance Case Portal) mutated end-to-end during Live Execution.

---

## Quick Start (Windows, macOS & Linux)

> Requires **Node.js 22.5+** (uses Node's built-in `node:sqlite`).

### Option A: Local Full-Stack Run

```bash
npm install
npm run build
npm start
```

- **App 1 (Echoform Capture)**: `http://localhost:4100/capture`
- **App 2 (Echoform Workforce & Admin Portal)**: `http://localhost:4100/workforce`
- **Health / K8s Probes**: `/api/live`, `/api/ready`, `/api/health`
- **Demo Accounts** (password in `demo_hybrid` mode: `EchoformDemo2026!`):
  - `maya.chen@meridianbank.internal` (`maker`)
  - `david.alvarez@meridianbank.internal` (`checker`)
  - `nadia.khoury@meridianbank.internal` (`admin`)
  - `robert.patel@meridianbank.internal` (`auditor`)

### Option B: Production Docker Deployment

```bash
cp .env.example .env
# Set ECHOFORM_MASTER_KEY, ECHOFORM_SESSION_SECRET, and ECHOFORM_AUTH_MODE=enforced in .env
docker compose up -d --build
```

### Option C: Native Desktop Apps (Electron)

```bash
cd desktop
npm install
npm run capture     # App 1: Echoform Capture (workstation recorder + floating HUD + global hotkeys)
npm run workforce   # App 2: Echoform Workforce (enterprise admin, connectors & approvals console)
```

### Run Automated Verification

```bash
npm run typecheck
npm test
```
