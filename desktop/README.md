# Cloner Desktop (Electron)

Native multi-platform desktop wrapper for **Cloner**, enabling seamless workflow capture across native applications (Microsoft Outlook, Excel, SAP, Core Banking terminals, PDF viewers, and browsers) on **macOS**, **Windows**, and **Linux**.

## Key Desktop Capabilities

- **Cross-App Screen & Window Picker** (`cloner:get-desktop-sources`): Uses Electron `desktopCapturer` to enumerate every connected display and open native application window with live thumbnails.
- **Automatic Active-Window Detection** (`cloner:get-active-window`): Lightweight OS window tracking (`osascript` on macOS, `xdotool`/`wmctrl` on Linux, PowerShell Win32 API on Windows) so Cloner automatically knows when an analyst switches from Outlook to Core Banking to Excel.
- **Global OS Shortcuts**:
  - `Cmd/Ctrl + Shift + R` — Toggle recording from any focused app.
  - `Cmd/Ctrl + Shift + M` — Mark a step and log the currently active desktop app & window title.
- **Floating Mini-Mode** (`cloner:toggle-mini-mode`): Collapses Cloner into a compact, always-on-top floating pill in the corner of your monitor while you work in other native apps.

## Setup & Running

### 1. Install Desktop Dependencies

```bash
cd desktop
npm install
```

### 2. Development Mode (Hot Reload with Vite + Backend)

In one terminal at the repository root, start the backend & web dev servers:

```bash
npm run dev
```

In a second terminal, launch Cloner Desktop pointing at `http://localhost:5173`:

```bash
cd desktop
npm run dev
```

### 3. Production Mode (Auto-Starts Built Backend)

Build the monorepo from the repository root, then launch Cloner Desktop:

```bash
npm run build
npm run desktop
```

Cloner Desktop automatically starts `server/dist/index.js` on port `4100`, waits for `/api/health`, and shuts the backend down cleanly when you quit the app.

## Packaging Installers (macOS, Windows, Linux)

First run `npm run build` at the repository root, then run one of the following inside `desktop/`:

```bash
# macOS (.dmg)
npm run dist:mac

# Windows (.exe NSIS installer)
npm run dist:win

# Linux (.AppImage)
npm run dist:linux
```

Packaged artifacts are output to `desktop/release/`.
