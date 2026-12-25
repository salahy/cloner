# Echoform — Observe the Craft. Deploy the Operator.

**Enterprise Multi-Platform Workflow Capture & Autonomous AI Workforce Platform** — built as **two distinct applications** sharing one unified, auditable control plane:

1. **App 1 · Echoform Capture (`/capture` + Lightweight Desktop HUD)**
   - Installed on domain experts' and ops analysts' workstations (or mobile devices) with **zero production credentials and zero execution privileges**.
   - Records multi-app workflows across **native desktop terminals, Outlook/Exchange, Excel spreadsheets, compliance web portals, and mobile apps** while capturing live voice narration and active-app context switches.
   - Enforces **On-Device Privacy Guard** (PII/IBAN/account-number redaction + Sensitive-Window Blocklist for password managers and HSM/2FA tokens).
   - Conducts a **voice/text Clarifying Interview** while the workflow is fresh, then publishes a signed **SHA-256 Redacted Handoff Package** to Echoform Workforce.

2. **App 2 · Echoform Workforce (`/workforce` + Enterprise Admin & Runtime Console)**
   - Used by **Ops Managers, Automation Leads, Checkers/Approvers, Security Admins, and Auditors**.
   - **Handoff Intake & AI Agent Forge**: Turns published handoff packages into named, executable AI agents with an interactive **Visual Branching DAG Blueprint** and `Draft → Staging → Production` lifecycle promotion.
   - **Admin & Connectors Hub**: Configure, rotate Vault secret paths, enforce domain allowlists & rate limits, test live connections, and register custom **MCP Servers** across Microsoft Graph (Outlook/Exchange), CoreBank ISO 20022 Ledger API, Treasury Excel Recon, Compliance Portal (Playwright), Windows UIA/VDI Pools, Teams/Mobile Push, and custom MCP tools.
   - **Security, Identity & Policy-as-Code**: Configure SSO (Entra ID / Okta), Secrets Vault (HashiCorp Vault / CyberArk / Azure Key Vault), **Four-Eyes Separation of Duties** (Makers cannot self-approve dual-control gates or Production promotions), and deterministic policy thresholds evaluated outside the LLM.
   - **Central Maker-Checker Approval Queue**: Review pending high-risk actions across all agents, inspect exact payloads/email drafts, and countersign with cryptographic SHA-256 approval digests.
   - **Live Bank-Ops Scenario Monitor (Meridian Bank Cross-Border Wire Ops)**: Real stateful backend systems (Enterprise Mail Inbox/Outbox, CoreBank Nostro Ledger, Excel Recon Workbook, Compliance Case Portal) that agents actually query and mutate in **Live Execution Mode**.
   - **Immutable SHA-256 Hash-Chained Audit Trail**: Append-only audit ledger (`prevHash → entryHash`) with one-click cryptographic chain integrity verification and SIEM JSON/CSV export.

---

## Quick Start (Windows, macOS & Linux)

> Requires **Node.js 22.5+** (uses Node's built-in `node:sqlite`).

### 1. Run the Full Echoform Platform (Web + API)

```bash
npm install
npm run build
npm start
```

- **App 1 (Echoform Capture)**: `http://localhost:4100/capture`
- **App 2 (Echoform Workforce & Admin Portal)**: `http://localhost:4100/workforce`

### 2. Run Native Desktop Apps (Electron)

```bash
cd desktop
npm install

# Launch App 1: Echoform Capture (workstation recorder + floating HUD + global hotkeys)
npm run capture

# Launch App 2: Echoform Workforce (enterprise admin, connectors & approvals console)
npm run workforce
```

Global desktop shortcuts in **Echoform Capture**:
- `Cmd/Ctrl + Shift + R` — Toggle Recording
- `Cmd/Ctrl + Shift + M` — Mark Step & Capture Active Desktop Window

### 3. Run Automated Verification

```bash
npm run typecheck
npm test
```

---

## Repository Structure

```text
cloner/
├── shared/     # Shared TypeScript contracts (@cloner/shared)
├── server/     # Echoform Control Plane API, SQLite DB, AI Engine, Policy Gate,
│               # Hash-Chained Audit Ledger, Live Bank-Ops Sandbox & Agent Runtime
├── web/        # Dual-App Studio Frontend (/capture + /workforce) & Mobile PWA
└── desktop/    # Dual-Mode Electron Desktop Apps (Echoform Capture HUD & Workforce Console)
```
