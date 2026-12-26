# Echoform — Observe the Craft. Deploy the Operator.

**Production-Hardened, Dual-App Enterprise Workflow Capture & Universal AI Agent Platform** — turning recorded human desktop/mobile work OR direct templates into **all 8 classes of AI Agents** with AES-256-GCM encryption, signed authentication & Four-Eyes RBAC, dedicated scoped Desktop Worker API tokens (`efw_...`), live runtime **PostgreSQL 17 HA** (`DATABASE_URL` + `FORCE` & `AS RESTRICTIVE` Row-Level Security) + zero-dependency **Redis RESP2** distributed rate limiting (`REDIS_URL`), live MCP JSON-RPC 2.0 tool discovery, RAG Knowledge Bases, persistent Long-Term Memory, Conversational Agent Chat, Cron scheduling, HMAC-SHA256 webhooks, an **isolated Node `--permission` child-process transform sandbox** (64 MB heap cap, `env: {}`, zero fs/net/child permissions), scheduled data retention & HMAC-SHA256 signed NDJSON cold archiving, a **Visual Fast-Cursor Replay Stage**, an **opt-in Live Windows Win32/UIA Smooth-Cursor Worker** with a persistent warm PowerShell host (`Ctrl+Shift+X` instant emergency kill-switch), and a tamper-evident HMAC-SHA256 audit chain.

> **📖 Illustrated System & Operations Guidebook:** See **[docs/GUIDEBOOK.md](./docs/GUIDEBOOK.md)** for the full 8-chapter walkthrough with 14 live screenshots covering Capture, Understanding, Interview, all 8 AI Agent Archetypes, Visual DAGs, Four-Eyes Approvals, Twin-Cursor/Skydive Co-Working, Connectors/MCP, Security Readiness, and Audit Verification.

---

## Two Dedicated Applications, One Enterprise Control Plane

### App 1 · Echoform Capture (`/capture` + `npm run desktop:capture`)
- Read-only workstation & mobile workflow recorder (**zero production credentials, zero execution privileges**).
- Records real monitors/windows and live microphone narration across **any desktop app** (Microsoft Excel workbooks/macros, custom WinForms/.NET/Java/Electron `.exe` apps, File Explorer/PDFs, Outlook, terminals, web portals, mobile).
- **Chunked Streaming Media Uploads**: Recordings larger than 4 MB stream in **5 MB chunks** (`/api/sessions/:id/media/chunks/*`) with live 5 MB RAM-draining flushes during capture, per-chunk retries, automatic `DELETE` cleanup on abort/unmount, magic-byte validation, and a 2-hour orphan sweeper.
- In Electron Desktop on Windows, captures active `.exe` process name, window title, and focused UI Automation control label via a **persistent warm PowerShell host** (`GetForegroundWindow()` + `.NET UIAutomationClient`), plus global hotkeys (`Ctrl+Shift+R` toggle record, `Ctrl+Shift+M` mark step) and automatic scene-change keyframes.
- **Automatic Voice Audio Fallback**: When an OpenAI or Gemini API key is configured (`redacted_cloud` / `standard_cloud`), `POST /api/sessions/:id/analyze` automatically transcribes uploaded `voice_audio` tracks via Whisper/Gemini whenever browser Web Speech text is absent (e.g., inside Electron Desktop).
- Enforces **On-Device Privacy Guard** (PII redaction + Sensitive-Window Blocklist auto-pause for 1Password, KeePassXC, Bitwarden, Windows Hello, SWIFT HSM Token, CyberArk PAM).
- Runs a **Clarifying Voice/Text Interview** and publishes a signed **SHA-256 Redacted Handoff Package** into Echoform Workforce.

### App 2 · Echoform Workforce (`/workforce` + `npm run desktop:workforce`)
- **All 8 Universal AI Agent Archetypes**:
  1. **Multi-App Bank & Ops Workflow Agent** (`email.read`, `desktop.action`, `spreadsheet.ops`, `browser.automate`, `email.send`)
  2. **Autonomous Goal & ReAct Reasoning Agent** (`llm.reason`, `knowledge.search`, `http.request`, `memory.ops`, `notify.user`)
  3. **Enterprise Policy & Knowledge Copilot (RAG)** (`knowledge.search`, `memory.ops`, `llm.reason` + interactive **Agent Chat** with BM25 citations)
  4. **Live Headless Browser Automation Agent** (`browser.automate` with DNS-rebinding & IPv4-mapped IPv6 SSRF guards + redirect-safe Playwright extraction)
  5. **Sandboxed Data & Reconciliation Analyst** (`spreadsheet.ops`, **isolated Node `--permission` child-process** with `env: {}`, zero fs/net/child permissions, 64 MB old-gen heap cap, and inner frozen zero-global `node:vm` `code.transform` sandbox, `fs.read_write`)
  6. **Universal MCP Tool-Calling Specialist** (real **Model Context Protocol JSON-RPC 2.0 client** with `tools/list` discovery and `tools/call` invocation + built-in banking MCP server at `/api/mcp/demo`)
  7. **Multi-Agent Orchestrator & Supervisor** (`agent.delegate` with recursion depth protection)
  8. **Desktop UIA / VDI & Mobile Worker Agent** (`desktop.action`, `mobile.action`, structured `# ECHOFORM_RPA_SPEC:` payloads, SQLite/PostgreSQL **Desktop Worker Job Queue** at `/api/worker/jobs`, dedicated `efw_...` Bearer Worker API tokens, and 20 s lease heartbeats)
- **Twin-Cursor & Skydive Co-Working Stage**: Built right into the **Run & Test Console** — renders named, colored second AI cursors with circular click ripples, dashed UIA bounding boxes, **`Act (Zero-Steal UIA)`** vs. **`Guide / Point`** modes, **`Deliberate` / `Balanced` / `Fast`** speeds, a live **3-Agent Twin-Cursor Demo** (operating across `LoanDeskPro.exe`, `Pricing_Model_Q4.xlsm`, and `CoreBank Terminal` simultaneously while your own mouse stays free), and the **Desktop/VDI Worker Queue**.
- **Enterprise Admin & Connectors Hub**: 7 pre-configured Vault-backed enterprise connectors + custom MCP server registry, HashiCorp Vault KV v2 live secret resolution (`VAULT_ADDR` / `VAULT_TOKEN`), risk tiers, egress domain allowlists, and rate limits.
- **Security, HA Runtime, SSO, Governance & Audit**:
  - **Live Runtime PostgreSQL 17 HA Backend**: Set `DATABASE_URL` to switch seamlessly from local SQLite WAL to PostgreSQL 17 via the async dual-dialect `SqlExecutor` (`server/src/db/sqlExecutor.ts`), applying `server/db/postgres-schema.sql` with `FORCE ROW LEVEL SECURITY`, `AS RESTRICTIVE` admin-write policies, `BEFORE UPDATE/DELETE/TRUNCATE` audit immutability triggers, and `pg_advisory_xact_lock` multi-node audit chain sequencing.
  - **Zero-Dependency Redis RESP2 Store**: Set `REDIS_URL` (`redis://` or `rediss://`) to back rate limiting and login lockouts across multiple nodes with automatic graceful fallback to bounded in-memory maps if Redis is unreachable.
  - **Dedicated Scoped Worker API Tokens**: Issue and revoke prefix-scoped `efw_...` tokens in **Governance & Security** (`/api/admin/worker-tokens`, SHA-256 + `timingSafeEqual`). Mutating `/api/worker/jobs/*` endpoints require a valid worker Bearer token in `enforced` mode (cannot access non-worker API routes).
  - **Scheduled Data Retention & HMAC-Signed Cold Archive**: Configurable retention windows (`ECHOFORM_RETENTION_RUNS_DAYS=90`, `ECHOFORM_RETENTION_JOBS_DAYS=30`, `ECHOFORM_RETENTION_AUDIT_ARCHIVE_DAYS=90`) export aged records to HMAC-SHA256 signed NDJSON archives (`GET /api/admin/retention/status`, `POST /api/admin/retention/run`) before atomically pruning terminal runs/jobs while keeping `audit_logs` strictly append-only.
  - **AES-256-GCM Encryption at Rest** (`ECHOFORM_MASTER_KEY` / `ECHOFORM_MASTER_KEY_FILE`, fail-fast in production), **`scrypt` Password Auth & Signed `HttpOnly` Cookies** (`enforced` by default with forced first-login password rotation), **strict CSP + COOP + `X-Frame-Options: DENY`**, and **OIDC / Entra ID / Okta SSO** (`/api/auth/oidc/status`, `/start`, `/callback` with JWKS/PKCE/nonce/`iss+sub` verification).
  - **Four-Eyes Separation of Duties** (ID-based Maker-Checker enforcement with no admin self-approval/self-promotion exemption, immutable approval blueprint snapshots, and server-side production+active gates on live runs), **HMAC-SHA256 Keyed Hash-Chained Immutable Audit Trail**, bounded HTTPS **SIEM webhook streaming**, **Policy-as-Code Deterministic Guardrails**, and **0 `npm audit` CVEs** across root workspaces and `desktop/` (pinned Electron `45.8.2` + `desktop/package-lock.json`).
  - **Live Bank-Ops Scenario (`Meridian Bank Cross-Border Wire Ops`)**: Stateful live backend systems mutated end-to-end during Live Execution (`demo_hybrid` seed only).

---

## Quick Start (Windows, macOS & Linux)

> Requires **Node.js 22.5+** (uses Node's built-in `node:sqlite` for local mode and `--permission` for isolated transform sandboxing; optional PostgreSQL 17 + Redis 7 for multi-node HA).

### Option A: Local Full-Stack Studio
```bash
npm install
npm run build
npm start            # local loopback (127.0.0.1) demo_hybrid mode with 1-click Demo Role Switcher
```
- **Auth Defaults to `enforced`:** Running `node server/dist/index.js` directly (or `npm run start:enforced`) enforces signed `HttpOnly` session cookies and refuses `demo_hybrid` unless `ECHOFORM_AUTH_MODE=demo_hybrid` is explicitly set **and** `HOST` is bound to loopback (`127.0.0.1` or `::1`) outside `NODE_ENV=production`. The local scripts (`npm run dev`, `npm start`, `npm run desktop:*`) opt into loopback `demo_hybrid` automatically for convenient workstation evaluation.
- **Starting in `enforced` Mode:** Demo accounts (`EchoformDemo2026!`) are **never** seeded in `enforced` mode. On a fresh database, provide `ECHOFORM_BOOTSTRAP_ADMIN_EMAIL` and `ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD` (min 12 chars); the web UI enforces first-login password rotation (`mustChangePassword`). In `NODE_ENV=production`, `ECHOFORM_MASTER_KEY` (or `ECHOFORM_MASTER_KEY_FILE`) is also required at boot:
  ```bash
  ECHOFORM_MASTER_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))") \
  ECHOFORM_BOOTSTRAP_ADMIN_EMAIL=admin@example.com \
  ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD="ChangeMeImmediately!2026" \
  npm run start:enforced
  ```
- **App 1 (Echoform Capture)**: `http://127.0.0.1:4100/capture`
- **App 2 (Echoform Workforce & Admin Portal)**: `http://127.0.0.1:4100/workforce`
- **Health / K8s Probes**: `/api/live`, `/api/ready` (includes `databaseDialect`), `/api/health` (minimal `{ ok, status, timestamp }` when unauthenticated in `enforced` mode)
- **Demo Accounts** (seeded **only** in local loopback `demo_hybrid` mode; password: `EchoformDemo2026!`):
  - `maya.chen@meridianbank.internal` (`maker`)
  - `david.alvarez@meridianbank.internal` (`checker`)
  - `nadia.khoury@meridianbank.internal` (`admin`)
  - `robert.patel@meridianbank.internal` (`auditor`)

### Option B: Windows Desktop App Testing (`C:\Users\salah\cloner`)
```powershell
git pull origin main
npm install

# First run automatically builds stale workspaces and installs pinned Electron 45.8.2 via npm ci (desktop/package-lock.json)!
# 1. Launch Echoform Capture (records real screen, Excel/.exe UIA focus, hotkeys Ctrl+Shift+R / Ctrl+Shift+M)
npm run desktop:capture

# 2. Try the Full-Screen Transparent Click-Through 3-Agent Twin-Cursor Demo (your real mouse stays 100% free!)
npm run desktop:twin-demo

# 3. Launch Echoform Workforce with OPT-IN Zero-Hijack Twin-Cursor Windows UIA Worker
#    - Uses a persistent warm PowerShell host (pre-loaded .NET UIA + Win32 P/Invoke) for sub-second live UIA/SendKeys actions
#    - Renews claimed job leases every 20s via POST /api/worker/jobs/:id/heartbeat
#    - In enforced mode, supply an efw_... token issued from Governance & Security:
#      $env:ECHOFORM_WORKER_TOKEN = "efw_..."
#    - EMERGENCY KILL-SWITCH ANYTIME: Press Ctrl+Shift+X (instant PowerShell host kill + abort)
npm run desktop:workforce:live
```
> **Windows Test-Day Checklist:**
> - **Stop any older `:4100` backend first** so the desktop shell spawns the freshly built server on `127.0.0.1:4100` (`ensure-electron.js` auto-installs root deps if missing, prefers `npm ci` against `desktop/package-lock.json`, and rebuilds whenever sources or `git HEAD` change).
> - **Side-by-side Capture + Workforce Live:** Safe to run `desktop:capture` and `desktop:workforce:live` concurrently — each uses an isolated `userData` profile, Capture registers `Ctrl+Shift+R`/`M`, and Workforce Live exclusively owns the `Ctrl+Shift+X` kill switch (which immediately stops heartbeats, kills the persistent PowerShell host + any fallback children, pauses polling, and reports `failed: emergency_stop`).
> - **Worker Auth in Enforced Mode:** Issue a prefix-scoped worker token (`efw_...`) in **Workforce → Governance & Security → Desktop Worker Tokens** and set `ECHOFORM_WORKER_TOKEN` before starting `npm run desktop:workforce:live`; `desktop/main.js` attaches `Authorization: Bearer <token>` strictly on `/api/worker/jobs*` requests while keeping session cookies for UI routes.
> - **Target apps & PowerShell:** Keep target apps (Excel, Notepad, browsers, `.exe` apps) at standard (non-Administrator) integrity so Windows UIPI permits UIA/input, and verify PowerShell runs in `FullLanguage` mode (`$ExecutionContext.SessionState.LanguageMode`).
> - **Safety guarantees:** Only live-mode jobs (`executionMode: "live"`) are claimed for Win32 UIA actuation; non-live/dry-run jobs never touch OS input. Full-app matching + foreground verification + no blind center-clicks prevent stray input, Per-Monitor V2 DPI scaling keeps overlays aligned at 125%/150%, destructive hotkeys are blocked on translated codes, and sensitive blocklisted apps (`1Password`, `KeePass`, `Bitwarden`, `CyberArk`, `Keychain Access`) always abort OS input. For browser STT without an API key, opt in via Chrome/Edge at `http://127.0.0.1:4100/capture`; in Electron Desktop, configure `GEMINI_API_KEY` or `OPENAI_API_KEY` (with `standard_cloud`) for automatic server-side transcription.

### Option C: Production Docker Deployment (Single-Node & PostgreSQL 17 + Redis 7 HA)
```bash
cp .env.example .env
# Required in production: ECHOFORM_MASTER_KEY (or ECHOFORM_MASTER_KEY_FILE),
# plus ECHOFORM_BOOTSTRAP_ADMIN_EMAIL and ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD (min 12 chars) on first boot.
# Optional: ECHOFORM_TRUST_PROXY, ECHOFORM_CORS_ORIGINS, OIDC, Vault, SMTP, LLM keys, and retention overrides.

# Single-node container (SQLite WAL):
docker compose up -d --build

# Multi-node HA stack (PostgreSQL 17 + Redis 7):
# Set DATABASE_URL=postgres://echoform:<password>@postgres:5432/echoform and REDIS_URL=redis://redis:6379/0 in .env
docker compose --profile ha up -d --build
```
- The production runtime image bundles `/app/server/db/postgres-schema.sql`, runs as non-root `node`, and exposes `HEALTHCHECK` against `GET /api/ready` (reporting active `databaseDialect`).

### Verification Suite
```bash
node --check desktop/main.js desktop/preload.js desktop/overlayPreload.js desktop/ensure-electron.js
npm run typecheck
npm run lint          # 0 warnings, 0 errors across 77 source files (web/server/shared)
npm run build         # Per-surface CSS split (24.78 kB shell CSS, -80% vs 126 kB); main JS 283.10 kB (87.30 kB gzip)
npm test              # Server (4 files: 36 passed, 1 skipped) + Web (5 files: 24 passed) = 60 passed
# Live PostgreSQL 17 HA E2E (runs schema, non-owner RLS, audit triggers, worker claims, retention, restart persistence):
TEST_DATABASE_URL=postgres://echoform:pass@127.0.0.1:5432/echoform npx --workspace=server vitest run src/__tests__/postgresHa.test.ts
npm run audit:all && npm audit --omit=dev
docker compose config --quiet && docker compose --profile ha config --quiet
```
