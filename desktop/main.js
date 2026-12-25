const {
  app,
  BrowserWindow,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  screen,
  session,
} = require('electron');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const APP_MODE =
  (process.env.ECHOFORM_APP || 'capture').toLowerCase() === 'workforce'
    ? 'workforce'
    : 'capture';
const IS_DEV =
  process.env.ECHOFORM_DEV === '1' || process.env.CLONER_DEV === '1';
const SERVER_PORT = Number(
  process.env.ECHOFORM_PORT || process.env.CLONER_PORT || 4100
);
const DEV_URL =
  process.env.ECHOFORM_DEV_URL ||
  process.env.CLONER_DEV_URL ||
  'http://localhost:5173';
const PROD_URL = `http://127.0.0.1:${SERVER_PORT}`;

const DEFAULT_SENSITIVE_BLOCKLIST = [
  '1Password',
  'KeePass',
  'Bitwarden',
  'CyberArk',
  'Keychain Access',
  'Private Banking VIP',
];

let mainWindow = null;
let serverProcess = null;
let isMiniMode = false;
let normalBounds = null;
let sensitiveWindowBlocklist = [...DEFAULT_SENSITIVE_BLOCKLIST];

function matchSensitiveBlocklist(appName, windowTitle) {
  const haystack = `${appName || ''} ${windowTitle || ''}`.toLowerCase();
  if (!haystack.trim()) return null;
  for (const pattern of sensitiveWindowBlocklist) {
    const p = String(pattern || '').trim();
    if (p && haystack.includes(p.toLowerCase())) {
      return p;
    }
  }
  return null;
}

function annotateWindowPrivacy(info) {
  if (!info) return null;
  const matched = matchSensitiveBlocklist(info.appName, info.windowTitle);
  return {
    ...info,
    isSensitiveWindow: Boolean(matched),
    matchedBlocklistRule: matched,
  };
}

function execFileAsync(command, args, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(String(stdout || '').trim());
      }
    );
  });
}

/**
 * Lightweight cross-platform OS active window detector with Privacy Guard blocklist.
 * Enables Echoform Capture to detect context switches across native apps
 * (e.g. Outlook -> CoreBank terminal -> Excel) while flagging/pausing on sensitive windows.
 */
async function getActiveWindowInfo() {
  const platform = process.platform;
  const timestamp = Date.now();

  try {
    if (platform === 'darwin') {
      const script = [
        'tell application "System Events"',
        '  set frontApp to first application process whose frontmost is true',
        '  set appName to name of frontApp',
        '  set winTitle to ""',
        '  try',
        '    set winTitle to name of front window of frontApp',
        '  end try',
        '  return appName & "|||" & winTitle',
        'end tell',
      ].join('\n');
      const output = await execFileAsync('osascript', ['-e', script]);
      const [appName = '', windowTitle = ''] = output.split('|||');
      if (appName) {
        return annotateWindowPrivacy({
          appName: appName.trim(),
          windowTitle: windowTitle.trim(),
          platform,
          timestamp,
        });
      }
      return null;
    }

    if (platform === 'linux') {
      try {
        const winId = await execFileAsync('xdotool', ['getactivewindow']);
        const windowTitle = await execFileAsync('xdotool', [
          'getwindowname',
          winId,
        ]);
        let appName = '';
        try {
          const pid = await execFileAsync('xdotool', ['getwindowpid', winId]);
          if (pid) {
            appName = await execFileAsync('ps', ['-p', pid, '-o', 'comm=']);
          }
        } catch {
          appName = windowTitle.split(' - ').pop() || 'Desktop App';
        }
        return annotateWindowPrivacy({
          appName: appName.trim() || 'Desktop App',
          windowTitle: windowTitle.trim(),
          platform,
          timestamp,
        });
      } catch {
        const list = await execFileAsync('wmctrl', ['-lp']);
        const firstLine = list.split('\n').find(Boolean);
        if (firstLine) {
          const parts = firstLine.trim().split(/\s+/);
          const windowTitle = parts.slice(4).join(' ');
          return annotateWindowPrivacy({
            appName: windowTitle.split(' - ').pop() || 'Desktop App',
            windowTitle,
            platform,
            timestamp,
          });
        }
        return null;
      }
    }

    if (platform === 'win32') {
      const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class Win32Focus {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@
$hwnd = [Win32Focus]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][Win32Focus]::GetWindowText($hwnd, $sb, $sb.Capacity)
$pidOut = 0
[void][Win32Focus]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
$proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
Write-Output ("{0}|||{1}" -f $proc.ProcessName, $sb.ToString())
`;
      const output = await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        psScript,
      ]);
      const [appName = '', windowTitle = ''] = output.split('|||');
      if (appName || windowTitle) {
        return annotateWindowPrivacy({
          appName: appName.trim() || 'Desktop App',
          windowTitle: windowTitle.trim(),
          platform,
          timestamp,
        });
      }
      return null;
    }
  } catch {
    return null;
  }

  return null;
}

function checkHealth(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function syncBlocklistFromBackend(baseUrl) {
  return new Promise((resolve) => {
    const req = http.get(`${baseUrl}/api/admin/security`, (res) => {
      let raw = '';
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed?.sensitiveWindowBlocklist)) {
            sensitiveWindowBlocklist = parsed.sensitiveWindowBlocklist
              .map((s) => String(s || '').trim())
              .filter(Boolean);
          }
        } catch {
          // Retain default blocklist
        }
        resolve();
      });
    });
    req.on('error', () => resolve());
    req.setTimeout(1500, () => {
      req.destroy();
      resolve();
    });
  });
}

async function waitForHealth(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await checkHealth(url);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function resolveServerEntry() {
  const candidates = [
    path.resolve(__dirname, '../server/dist/index.js'),
    path.resolve(process.resourcesPath || '', 'server/dist/index.js'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

async function ensureBackendServer() {
  if (IS_DEV) {
    await syncBlocklistFromBackend(PROD_URL);
    return;
  }

  const healthUrl = `${PROD_URL}/api/health`;
  if (await checkHealth(healthUrl)) {
    await syncBlocklistFromBackend(PROD_URL);
    return;
  }

  const serverEntry = resolveServerEntry();
  if (!serverEntry) {
    console.warn(
      '[Echoform Desktop] Built server/dist/index.js not found. Run `npm run build` in repo root first.'
    );
    return;
  }

  const repoRoot = path.resolve(__dirname, '..');
  serverProcess = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(SERVER_PORT),
    },
    stdio: 'inherit',
  });

  serverProcess.on('exit', () => {
    serverProcess = null;
  });

  const healthy = await waitForHealth(healthUrl, 15000);
  if (healthy) {
    await syncBlocklistFromBackend(PROD_URL);
  }
}

function createMainWindow() {
  const isWorkforce = APP_MODE === 'workforce';
  const windowWidth = isWorkforce ? 1440 : 1180;
  const windowHeight = isWorkforce ? 920 : 800;
  const routePath = isWorkforce ? '/workforce' : '/capture';

  mainWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    minWidth: 380,
    minHeight: 140,
    backgroundColor: '#f6f5f1',
    title: isWorkforce
      ? 'Echoform Workforce — Enterprise AI Agents & Operations Portal'
      : 'Echoform Capture — Workstation Workflow Recorder',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      additionalArguments: [`--echoform-app-mode=${APP_MODE}`],
    },
  });

  const baseUrl = (IS_DEV ? DEV_URL : PROD_URL).replace(/\/$/, '');
  mainWindow.loadURL(`${baseUrl}${routePath}`);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerDisplayAndMediaPermissions() {
  session.defaultSession.setPermissionRequestHandler(
    (_webContents, permission, callback) => {
      const allowed = [
        'media',
        'display-capture',
        'clipboard-read',
        'clipboard-sanitized-write',
      ];
      callback(allowed.includes(permission));
    }
  );

  if (
    typeof session.defaultSession.setDisplayMediaRequestHandler === 'function'
  ) {
    session.defaultSession.setDisplayMediaRequestHandler(
      async (_request, callback) => {
        try {
          const sources = await desktopCapturer.getSources({
            types: ['screen', 'window'],
          });
          if (sources.length > 0) {
            callback({ video: sources[0], audio: 'loopback' });
          } else {
            callback({});
          }
        } catch {
          callback({});
        }
      },
      { useSystemPicker: true }
    );
  }
}

function registerIpcHandlers() {
  const getSourcesHandler = async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: true,
    });
    return sources.map((source) => ({
      id: source.id,
      name: source.name,
      displayId: source.display_id || undefined,
      thumbnailDataUrl: source.thumbnail.toDataURL(),
      appIconDataUrl:
        source.appIcon && !source.appIcon.isEmpty()
          ? source.appIcon.toDataURL()
          : null,
    }));
  };

  const getActiveWindowHandler = async () => getActiveWindowInfo();

  const toggleMiniModeHandler = (_event, enable) => {
    if (!mainWindow) return { miniMode: false };

    const targetState = typeof enable === 'boolean' ? enable : !isMiniMode;

    if (targetState && !isMiniMode) {
      normalBounds = mainWindow.getBounds();
      const display = screen.getDisplayMatching(normalBounds);
      const { workArea } = display;
      const miniWidth = 430;
      const miniHeight = 160;

      mainWindow.setAlwaysOnTop(true, 'floating');
      mainWindow.setBounds(
        {
          x: Math.round(workArea.x + workArea.width - miniWidth - 20),
          y: Math.round(workArea.y + 20),
          width: miniWidth,
          height: miniHeight,
        },
        true
      );
      isMiniMode = true;
    } else if (!targetState && isMiniMode) {
      mainWindow.setAlwaysOnTop(false);
      if (normalBounds) {
        mainWindow.setBounds(normalBounds, true);
      } else {
        const w = APP_MODE === 'workforce' ? 1440 : 1180;
        const h = APP_MODE === 'workforce' ? 920 : 800;
        mainWindow.setSize(w, h, true);
        mainWindow.center();
      }
      isMiniMode = false;
    }

    return { miniMode: isMiniMode };
  };

  const setBlocklistHandler = (_event, patterns) => {
    if (Array.isArray(patterns)) {
      sensitiveWindowBlocklist = patterns
        .map((p) => String(p || '').trim())
        .filter(Boolean);
    }
    return { ok: true, count: sensitiveWindowBlocklist.length };
  };

  // Register both echoform:* and legacy cloner:* channels cleanly
  ipcMain.handle('echoform:get-desktop-sources', getSourcesHandler);
  ipcMain.handle('cloner:get-desktop-sources', getSourcesHandler);

  ipcMain.handle('echoform:get-active-window', getActiveWindowHandler);
  ipcMain.handle('cloner:get-active-window', getActiveWindowHandler);

  ipcMain.handle('echoform:toggle-mini-mode', toggleMiniModeHandler);
  ipcMain.handle('cloner:toggle-mini-mode', toggleMiniModeHandler);

  ipcMain.handle('echoform:set-blocklist', setBlocklistHandler);
  ipcMain.handle('cloner:set-blocklist', setBlocklistHandler);
}

function registerGlobalShortcuts() {
  globalShortcut.register('CommandOrControl+Shift+R', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const activeWindow = await getActiveWindowInfo();
    const payload = {
      action: 'toggle-recording',
      activeWindow,
    };
    mainWindow.webContents.send('echoform:shortcut', payload);
  });

  globalShortcut.register('CommandOrControl+Shift+M', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const activeWindow = await getActiveWindowInfo();
    const payload = {
      action: 'mark-step',
      activeWindow,
    };
    mainWindow.webContents.send('echoform:shortcut', payload);
  });
}

app.whenReady().then(async () => {
  registerDisplayAndMediaPermissions();
  registerIpcHandlers();
  await ensureBackendServer();
  createMainWindow();
  registerGlobalShortcuts();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('before-quit', () => {
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill('SIGTERM');
    serverProcess = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
