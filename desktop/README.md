# Echoform Desktop (Dual-App Native Electron Wrapper)

Native multi-platform desktop wrapper for the **Echoform** suite on **Windows**, **macOS**, and **Linux** — supporting both standalone desktop apps from one unified build:

1. **Echoform Capture** (`ECHOFORM_APP=capture`, default) — Streamlined analyst workstation recorder (`1180×800`) opening directly to `/capture`, with cross-app screen & window picker, active-window tracking across Outlook / CoreBank / Excel, **Privacy Guard sensitive-window blocklist**, global OS hotkeys, and **Floating Mini-HUD**.
2. **Echoform Workforce** (`ECHOFORM_APP=workforce`) — Full enterprise operations console (`1440×920`) opening directly to `/workforce` for Handoff Intake, AI Agent Forge, Maker-Checker Approval Queue, Live Bank-Ops Systems Monitor, Connectors Hub, Security/SSO/Vault/Policy-as-Code Admin, and Immutable SHA-256 Audit Trail.

## Native Capabilities

- **Cross-App Screen & Window Picker** (`echoform:get-desktop-sources`): Enumerates every connected monitor and native desktop window with live thumbnails via Electron `desktopCapturer`.
- **Automatic Active-Window Detection + Privacy Guard** (`echoform:get-active-window`): Native OS focus tracking (`osascript` on macOS, `xdotool`/`wmctrl` on Linux, PowerShell Win32 API on Windows) cross-checked against your Security & Governance **Sensitive-Window Blocklist** (e.g. `1Password`, `CyberArk`, `KeePass`, `Private Banking VIP`).
- **Global OS Shortcuts**:
  - `Cmd/Ctrl + Shift + R` — Toggle recording from any focused native app.
  - `Cmd/Ctrl + Shift + M` — Mark a step and log the currently focused app & window title (automatically blocked if the focused window matches the Privacy Guard blocklist).
- **Floating Mini-HUD** (`echoform:toggle-mini-mode`): Collapses Echoform Capture into a compact always-on-top floating pill (`430×160`) in the upper-right corner while working in Outlook, Excel, or CoreBank.
- **Dual Bridge Aliases**: Exposes both `window.echoformDesktop` and `window.clonerDesktop` so all renderer hooks remain compatible.

## Setup & Launching

### 1. Install Desktop Dependencies

```bash
cd desktop
npm install
```

### 2. Development Mode (Hot Reload against Vite + Backend)

In Terminal 1 at the repository root, start the backend & web dev servers:

```bash
npm run dev
```

In Terminal 2 inside `desktop/`:

**macOS / Linux:**

```bash
# Launch App 1: Echoform Capture (workstation recorder -> /capture)
npm run dev:capture

# Launch App 2: Echoform Workforce (enterprise console -> /workforce)
npm run dev:workforce
```

**Windows (PowerShell):**

```powershell
# Launch App 1: Echoform Capture
$env:ECHOFORM_DEV="1"; $env:ECHOFORM_APP="capture"; npx electron .

# Launch App 2: Echoform Workforce
$env:ECHOFORM_DEV="1"; $env:ECHOFORM_APP="workforce"; npx electron .
```

### 3. Production Mode (Auto-Starts Built Backend on Port 4100)

First build the monorepo from the repository root:

```bash
npm run build
```

Then launch either desktop app from `desktop/`:

**macOS / Linux:**

```bash
# App 1: Echoform Capture (/capture)
npm run capture

# App 2: Echoform Workforce (/workforce)
npm run workforce
```

**Windows (PowerShell):**

```powershell
# App 1: Echoform Capture (/capture)
$env:ECHOFORM_APP="capture"; npx electron .

# App 2: Echoform Workforce (/workforce)
$env:ECHOFORM_APP="workforce"; npx electron .
```

Echoform Desktop automatically launches `server/dist/index.js` on port `4100`, syncs the active Sensitive-Window Blocklist from `/api/admin/security`, waits for `/api/health`, and shuts the backend down cleanly on quit.

## Packaging Native Installers (macOS, Windows, Linux)

Build the monorepo first (`npm run build` at repo root), then run inside `desktop/`:

```bash
# macOS (.dmg)
npm run dist:mac

# Windows (.exe NSIS installer)
npm run dist:win

# Linux (.AppImage)
npm run dist:linux
```

Packaged installers are written to `desktop/release/`.
