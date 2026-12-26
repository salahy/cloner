const {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  screen,
  session,
} = require('electron');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

function getCliArgValue(prefix) {
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : null;
}

const CLI_APP_ARG = getCliArgValue('--app=');
const CLI_DEV = process.argv.includes('--dev');
const CLI_WORKER = process.argv.includes('--worker');
const CLI_LIVE_EXEC = process.argv.includes('--live-exec');
const CLI_TWIN_DEMO = process.argv.includes('--twin-demo');

const APP_MODE =
  (CLI_APP_ARG || process.env.ECHOFORM_APP || 'capture').toLowerCase() ===
  'workforce'
    ? 'workforce'
    : 'capture';
const IS_DEV =
  CLI_DEV || process.env.ECHOFORM_DEV === '1' || process.env.CLONER_DEV === '1';
const WORKER_MODE =
  CLI_WORKER ||
  process.env.ECHOFORM_WORKER === '1' ||
  APP_MODE === 'workforce';
const WORKER_POLL_MS = 1500;
const SERVER_PORT = Number(
  process.env.ECHOFORM_PORT || process.env.CLONER_PORT || 4100
);
const DEV_URL =
  process.env.ECHOFORM_DEV_URL ||
  process.env.CLONER_DEV_URL ||
  'http://localhost:5173';
const PROD_URL = `http://127.0.0.1:${SERVER_PORT}`;
const BASE_URL = (IS_DEV ? DEV_URL : PROD_URL).replace(/\/$/, '');
const WORKER_ID = `echoform-desktop-${os.hostname()}`;

// Give each mode its own Chromium profile. Running `desktop:capture` and
// `desktop:workforce:live` side by side otherwise shares one userData dir,
// which on Windows causes LevelDB/cookie lock contention in the 2nd instance.
try {
  app.setPath(
    'userData',
    path.join(
      app.getPath('appData'),
      APP_MODE === 'workforce' ? 'Echoform Workforce' : 'Echoform Capture'
    )
  );
} catch (err) {
  console.warn('[Echoform Desktop] Could not set per-mode userData path:', err);
}

function isAllowedEchoformUrl(targetUrl) {
  if (!targetUrl || typeof targetUrl !== 'string') return false;
  try {
    const parsed = new URL(targetUrl);
    const allowed = new URL(BASE_URL);
    return parsed.origin === allowed.origin;
  } catch {
    return false;
  }
}

const DEFAULT_SENSITIVE_BLOCKLIST = [
  '1Password',
  'KeePass',
  'Bitwarden',
  'CyberArk',
  'Keychain Access',
  'Private Banking VIP',
];

let mainWindow = null;
let overlayWindow = null;
let overlayReady = false;
let overlayOrigin = { x: 0, y: 0 };
let serverProcess = null;
let isMiniMode = false;
let normalBounds = null;
let sensitiveWindowBlocklist = [...DEFAULT_SENSITIVE_BLOCKLIST];
let workerPollTimer = null;
let workerPollInFlight = false;
let liveDesktopExecution =
  CLI_LIVE_EXEC || process.env.ECHOFORM_DESKTOP_EXECUTE === '1';
let overlayMode = 'act';
let overlayActionSpeed = 'fast';
// Emergency stop (kill switch) state + in-flight PowerShell children so the
// kill switch can terminate an action that is already running.
let emergencyStopActive = false;
let emergencyStopAccelerator = null;
const activePsChildren = new Set();
const skippedLiveJobIds = new Set();
let workerAuthWarned = false;
let isQuitting = false;

process.on('uncaughtException', (err) => {
  console.error('[Echoform Desktop] Uncaught exception in main process:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Echoform Desktop] Unhandled promise rejection in main process:', reason);
});

const MAX_BLOCKLIST_ENTRIES = 500;
const MAX_BLOCKLIST_PATTERN_LEN = 200;

/**
 * Normalizes a blocklist coming from IPC or the backend. The built-in defaults
 * are ALWAYS kept, so a renderer (or an empty server config) can never wipe
 * the Privacy Guard.
 */
function sanitizeBlocklist(patterns) {
  const merged = [...DEFAULT_SENSITIVE_BLOCKLIST];
  if (Array.isArray(patterns)) {
    for (const p of patterns) {
      if (typeof p !== 'string') continue;
      const trimmed = p.trim().slice(0, MAX_BLOCKLIST_PATTERN_LEN);
      if (trimmed) merged.push(trimmed);
    }
  }
  const seen = new Set();
  const out = [];
  for (const p of merged) {
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
    if (out.length >= MAX_BLOCKLIST_ENTRIES) break;
  }
  return out;
}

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

// PowerShell cold start + Add-Type C# compile + UIAutomation load routinely takes
// 1-3s on Windows, so probes need a generous timeout or they silently return null.
const ACTIVE_WINDOW_TIMEOUT_MS = 5000;
const PS_ACTION_TIMEOUT_MS = 15000;

// Emit UTF-8 from PowerShell so non-ASCII window titles survive (default is the
// OEM codepage when stdout is redirected, which garbles them for Node).
const PS_UTF8_PREAMBLE = `
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$OutputEncoding = [System.Text.Encoding]::UTF8
`;

function execFileAsync(command, args, timeoutMs = ACTIVE_WINDOW_TIMEOUT_MS) {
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

let activeWindowProbe = null;

/**
 * Single-flight wrapper: the renderer poller, global hotkeys and the worker can
 * all ask at once; share one PowerShell probe instead of piling up processes.
 */
function getActiveWindowInfo() {
  if (activeWindowProbe) return activeWindowProbe;
  activeWindowProbe = getActiveWindowInfoUncached().finally(() => {
    activeWindowProbe = null;
  });
  return activeWindowProbe;
}

/**
 * Lightweight cross-platform OS active window detector with Privacy Guard blocklist.
 * Enables Echoform Capture to detect context switches across native apps
 * (e.g. Outlook -> CoreBank terminal -> Excel) while flagging/pausing on sensitive windows.
 */
async function getActiveWindowInfoUncached() {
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
      const psScript = PS_UTF8_PREAMBLE + `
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
$procName = if ($proc -and $proc.ProcessName) { $proc.ProcessName } else { "" }
$uiControl = ""
try {
  Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
  $el = [System.Windows.Automation.AutomationElement]::FocusedElement
  if ($null -ne $el -and $el.Current.Name) {
    $uiControl = [string]$el.Current.Name
  }
} catch {
  $uiControl = ""
}
Write-Output ("{0}|||{1}|||{2}" -f $procName, $sb.ToString(), $uiControl)
`;
      const output = await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        psScript,
      ]);
      const [processName = '', windowTitle = '', uiControl = ''] =
        output.split('|||');
      const trimmedProc = processName.trim();
      const trimmedTitle = windowTitle.trim();
      const trimmedControl = uiControl.trim();
      if (trimmedProc || trimmedTitle) {
        return annotateWindowPrivacy({
          appName: trimmedProc || 'Desktop App',
          processName: trimmedProc || undefined,
          windowTitle: trimmedTitle,
          uiControl: trimmedControl || undefined,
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

async function syncBlocklistFromBackend(baseUrl) {
  try {
    const res = await httpJsonRequest(
      `${baseUrl}/api/admin/security`,
      'GET',
      null,
      1500
    );
    if (
      res.statusCode >= 200 &&
      res.statusCode < 300 &&
      Array.isArray(res.data?.sensitiveWindowBlocklist)
    ) {
      sensitiveWindowBlocklist = sanitizeBlocklist(
        res.data.sensitiveWindowBlocklist
      );
    }
  } catch {
    // Fail closed: retain current blocklist (always includes DEFAULT_SENSITIVE_BLOCKLIST)
  }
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
    console.log(
      `[Echoform Desktop] Reusing backend already listening on ${PROD_URL}. If it was started from an older build, stop it and relaunch.`
    );
    await syncBlocklistFromBackend(PROD_URL);
    return;
  }

  const serverEntry = resolveServerEntry();
  if (!serverEntry) {
    const msg =
      'Built server/dist/index.js not found. Run `npm install` and `npm run build` in the repo root, then relaunch.';
    console.warn(`[Echoform Desktop] ${msg}`);
    dialog.showErrorBox('Echoform backend not built', msg);
    return;
  }

  const repoRoot = app.isPackaged
    ? process.resourcesPath
    : path.resolve(__dirname, '..');
  const useSystemNode = !app.isPackaged;
  const nodeCommand = useSystemNode
    ? process.platform === 'win32'
      ? 'node.exe'
      : 'node'
    : process.execPath;
  const spawnEnv = {
    ...process.env,
    PORT: String(SERVER_PORT),
    // Local desktop backend: loopback only (no Windows Firewall prompt, no LAN
    // exposure of the job API that drives live SendKeys) + local demo auth.
    HOST: '127.0.0.1',
    ECHOFORM_AUTH_MODE: process.env.ECHOFORM_AUTH_MODE || 'demo_hybrid',
  };
  if (!useSystemNode) {
    spawnEnv.ELECTRON_RUN_AS_NODE = '1';
  }

  let spawnFailure = null;
  serverProcess = spawn(nodeCommand, [serverEntry], {
    cwd: repoRoot,
    env: spawnEnv,
    stdio: 'inherit',
    windowsHide: true,
  });

  serverProcess.on('error', (err) => {
    spawnFailure = `Could not start ${nodeCommand}: ${err && err.message ? err.message : String(err)}`;
    console.error(`[Echoform Desktop] ${spawnFailure}`);
    serverProcess = null;
  });

  serverProcess.on('exit', (code, signal) => {
    if (!spawnFailure && !isQuitting) {
      spawnFailure = `Backend process exited (code=${code}, signal=${signal || 'none'}). See the terminal output above.`;
      console.error(`[Echoform Desktop] ${spawnFailure}`);
    }
    serverProcess = null;
  });

  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 20000) {
    if (spawnFailure) break;
    if (await checkHealth(healthUrl)) {
      healthy = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  if (healthy) {
    await syncBlocklistFromBackend(PROD_URL);
    return;
  }

  const reason =
    spawnFailure ||
    `Backend did not become healthy on ${healthUrl} within 20s. See the terminal output above.`;
  dialog.showErrorBox(
    'Echoform backend failed to start',
    `${reason}\n\nTry: npm install && npm run build (repo root), make sure port ${SERVER_PORT} is free, then relaunch.`
  );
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
      sandbox: true,
      additionalArguments: [`--echoform-app-mode=${APP_MODE}`],
    },
  });

  // Security guards: deny navigation or popups outside the Echoform origin
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedEchoformUrl(targetUrl)) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedEchoformUrl(url)) {
      return { action: 'allow' };
    }
    return { action: 'deny' };
  });

  // Renderer crash & hang recovery
  mainWindow.webContents.on('render-process-gone', async (_event, details) => {
    console.error(
      `[Echoform Desktop] Renderer process gone (reason=${details?.reason || 'unknown'}, exitCode=${details?.exitCode ?? 'n/a'}).`
    );
    if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    try {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'error',
        title: 'Echoform window crashed',
        message: `The Echoform renderer stopped unexpectedly (${details?.reason || 'crashed'}).`,
        buttons: ['Reload', 'Close'],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0 && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadURL(`${BASE_URL}${routePath}`);
      }
    } catch {
      // Window may already be closing
    }
  });

  mainWindow.on('unresponsive', async () => {
    console.warn('[Echoform Desktop] Main window became unresponsive.');
    if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    try {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Echoform is not responding',
        message: 'The Echoform window stopped responding. Would you like to reload it?',
        buttons: ['Wait', 'Reload'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response === 1 && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.reloadIgnoringCache();
      }
    } catch {
      // Ignore if closed while dialog pending
    }
  });

  mainWindow.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return;
      console.error(
        `[Echoform Desktop] Failed to load ${validatedURL}: (${errorCode}) ${errorDescription}`
      );
    }
  );

  mainWindow.loadURL(`${BASE_URL}${routePath}`);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerDisplayAndMediaPermissions() {
  const allowedPermissions = [
    'media',
    'display-capture',
    'clipboard-read',
    'clipboard-sanitized-write',
  ];

  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback) => {
      const requestingUrl = webContents ? webContents.getURL() : '';
      if (!isAllowedEchoformUrl(requestingUrl)) {
        callback(false);
        return;
      }
      callback(allowedPermissions.includes(permission));
    }
  );

  if (typeof session.defaultSession.setPermissionCheckHandler === 'function') {
    session.defaultSession.setPermissionCheckHandler(
      (_webContents, permission, requestingOrigin) => {
        if (!isAllowedEchoformUrl(requestingOrigin)) {
          return false;
        }
        return allowedPermissions.includes(permission);
      }
    );
  }

  if (
    typeof session.defaultSession.setDisplayMediaRequestHandler === 'function'
  ) {
    session.defaultSession.setDisplayMediaRequestHandler(
      async (request, callback) => {
        try {
          const frameUrl = request?.frame?.url || '';
          if (frameUrl && !isAllowedEchoformUrl(frameUrl)) {
            callback({});
            return;
          }
          const sources = await desktopCapturer.getSources({
            types: ['screen', 'window'],
          });
          if (sources.length > 0) {
            // Note: on Windows useSystemPicker is macOS-only, so Electron falls back
            // to this handler (Capture UI normally passes an explicit source via getUserMedia).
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

async function httpJsonRequest(urlString, method = 'GET', bodyObj = null, timeoutMs = 4000) {
  let cookieHeader = '';
  if (app.isReady() && session?.defaultSession?.cookies) {
    try {
      const cookies = await session.defaultSession.cookies.get({ url: urlString });
      if (Array.isArray(cookies) && cookies.length > 0) {
        cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }
    } catch {
      cookieHeader = '';
    }
  }

  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlString);
    } catch (err) {
      reject(err);
      return;
    }

    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const headers = {};
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }

    const req = http.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 80,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json = null;
          if (raw) {
            try {
              json = JSON.parse(raw);
            } catch {
              json = null;
            }
          }
          resolve({ statusCode: res.statusCode || 0, data: json, raw });
        });
      }
    );

    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Request timed out'));
    });

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

const FORBIDDEN_MODIFIER_TOKENS = new Set([
  'win',
  'lwin',
  'rwin',
  'windows',
  'cmd',
  'command',
  'super',
  'meta',
  'os',
]);

function isBlockedSendKeysCode(code) {
  if (!code || typeof code !== 'string') return true;
  // Block destructive / focus-stealing / system-menu combos on the translated SendKeys form:
  // - Any Alt+F4 variant (incl. Ctrl+Alt+F4, Shift+Alt+F4, Menu+F4)
  // - Any Ctrl+F4 variant
  // - Ctrl+Alt+Del
  // - Shift+Del (permanent delete)
  // - Ctrl+Esc / Ctrl+Shift+Esc / Alt+Esc (Start menu / Task Manager / window switch)
  // - Alt+Tab (window switch)
  // - Alt+Space (window system menu, e.g. Alt+Space, C)
  // - Ctrl+W / Ctrl+Shift+W / Ctrl+Q (close tab/window / quit app)
  const blockedPatterns = [
    /%.*\{F4\}/i,
    /\^.*\{F4\}/i,
    /\^.*%.*\{DEL\}/i,
    /\+.*\{DEL\}/i,
    /[\^%].*\{ESC\}/i,
    /%.*\{TAB\}/i,
    /%.* /,
    /^\^\+?[wq]$/i,
  ];
  return blockedPatterns.some((re) => re.test(code));
}

function translateHotkeyToSendKeys(rawHotkey) {
  if (!rawHotkey || typeof rawHotkey !== 'string') return '';
  const namedKeyMap = {
    enter: '{ENTER}',
    return: '{ENTER}',
    tab: '{TAB}',
    esc: '{ESC}',
    escape: '{ESC}',
    space: ' ',
    backspace: '{BS}',
    bksp: '{BS}',
    del: '{DEL}',
    delete: '{DEL}',
    home: '{HOME}',
    end: '{END}',
    pgup: '{PGUP}',
    pageup: '{PGUP}',
    pgdn: '{PGDN}',
    pagedown: '{PGDN}',
    up: '{UP}',
    down: '{DOWN}',
    left: '{LEFT}',
    right: '{RIGHT}',
  };

  const parts = rawHotkey
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 3);

  const translated = [];
  for (const combo of parts) {
    const tokens = combo
      .split('+')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) continue;

    // Reject if any OS/meta modifier or key appears anywhere in the combo
    if (tokens.some((t) => FORBIDDEN_MODIFIER_TOKENS.has(t))) {
      console.warn(`[Echoform Worker] Blocked OS-level hotkey sequence: "${rawHotkey}"`);
      return '';
    }

    let hasCtrl = false;
    let hasAlt = false;
    let hasShift = false;
    let unknownMod = false;
    const keyToken = tokens[tokens.length - 1];
    for (let i = 0; i < tokens.length - 1; i += 1) {
      const mod = tokens[i];
      if (mod === 'ctrl' || mod === 'control') hasCtrl = true;
      else if (mod === 'alt' || mod === 'menu') hasAlt = true;
      else if (mod === 'shift') hasShift = true;
      else unknownMod = true;
    }
    if (unknownMod) {
      console.warn(`[Echoform Worker] Rejected unknown hotkey modifier in "${rawHotkey}"`);
      return '';
    }

    let keyCode = '';
    if (/^[a-z0-9]$/.test(keyToken)) {
      keyCode = keyToken;
    } else if (/^f([1-9]|1[0-2])$/.test(keyToken)) {
      keyCode = `{${keyToken.toUpperCase()}}`;
    } else if (namedKeyMap[keyToken]) {
      keyCode = namedKeyMap[keyToken];
    }

    if (!keyCode) continue;

    // Canonical modifier order (^, %, +) makes translated-code checks unambiguous
    const code = `${hasCtrl ? '^' : ''}${hasAlt ? '%' : ''}${hasShift ? '+' : ''}${keyCode}`;
    if (isBlockedSendKeysCode(code)) {
      console.warn(
        `[Echoform Worker] Blocked restricted hotkey "${combo}" (translated: "${code}") in sequence "${rawHotkey}"`
      );
      // Abort the entire multi-step sequence so follow-up keys (e.g. "c" after "alt+space") are never sent
      return '';
    }

    translated.push(code);
  }

  return translated.join('|||');
}

function execPowerShellWithEnv(
  psScript,
  extraEnv = {},
  timeoutMs = PS_ACTION_TIMEOUT_MS
) {
  return new Promise((resolve, reject) => {
    if (emergencyStopActive) {
      const stopErr = new Error('emergency_stop');
      stopErr.code = 'EMERGENCY_STOP';
      reject(stopErr);
      return;
    }

    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, ...extraEnv },
      },
      (err, stdout, stderr) => {
        activePsChildren.delete(child);
        if (emergencyStopActive) {
          const stopErr = new Error('emergency_stop');
          stopErr.code = 'EMERGENCY_STOP';
          reject(stopErr);
          return;
        }
        if (err) {
          reject(new Error(stderr ? String(stderr).trim() : err.message));
          return;
        }
        resolve(String(stdout || '').trim());
      }
    );
    activePsChildren.add(child);
  });
}

function killActivePowerShellChildren() {
  for (const child of Array.from(activePsChildren)) {
    try {
      child.kill();
    } catch {
      // Best-effort process termination
    }
    activePsChildren.delete(child);
  }
}

function parseRpaSpec(actionScript) {
  if (!actionScript || typeof actionScript !== 'string') {
    return { executionMode: 'dry_run' };
  }
  const match = actionScript.match(/^#\s*ECHOFORM_RPA_SPEC:\s*(\{.*\})\s*$/m);
  if (!match || !match[1]) {
    return { executionMode: 'dry_run' };
  }
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === 'object' ? parsed : { executionMode: 'dry_run' };
  } catch {
    return { executionMode: 'dry_run' };
  }
}

function speedDelayMs(speed) {
  if (speed === 'deliberate') return 850;
  if (speed === 'balanced') return 420;
  return 190;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getOverlayUnionBounds() {
  const displays =
    typeof screen.getAllDisplays === 'function' ? screen.getAllDisplays() : [];
  if (!Array.isArray(displays) || displays.length === 0) {
    return screen.getPrimaryDisplay().bounds;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const d of displays) {
    const b = d && d.bounds;
    if (!b) continue;
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.width > maxX) maxX = b.x + b.width;
    if (b.y + b.height > maxY) maxY = b.y + b.height;
  }
  if (!Number.isFinite(minX)) {
    return screen.getPrimaryDisplay().bounds;
  }
  return {
    x: Math.round(minX),
    y: Math.round(minY),
    width: Math.max(1, Math.round(maxX - minX)),
    height: Math.max(1, Math.round(maxY - minY)),
  };
}

function syncOverlayBounds() {
  const bounds = getOverlayUnionBounds();
  overlayOrigin = { x: bounds.x, y: bounds.y };
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    try {
      overlayWindow.setBounds(bounds);
    } catch {
      // Ignore transient display-change errors
    }
  }
  return bounds;
}

function physicalToDipCoords(physX, physY, physBox) {
  let dipX = Math.round(physX);
  let dipY = Math.round(physY);
  let dipBox = physBox
    ? {
        left: Math.round(physBox.left),
        top: Math.round(physBox.top),
        width: Math.max(1, Math.round(physBox.width)),
        height: Math.max(1, Math.round(physBox.height)),
      }
    : null;

  if (process.platform === 'win32') {
    try {
      if (typeof screen.screenToDipPoint === 'function') {
        const pt = screen.screenToDipPoint({ x: dipX, y: dipY });
        dipX = Math.round(pt.x);
        dipY = Math.round(pt.y);
      }
      if (dipBox && typeof screen.screenToDipRect === 'function') {
        const rect = screen.screenToDipRect(null, {
          x: dipBox.left,
          y: dipBox.top,
          width: dipBox.width,
          height: dipBox.height,
        });
        dipBox = {
          left: Math.round(rect.x),
          top: Math.round(rect.y),
          width: Math.max(1, Math.round(rect.width)),
          height: Math.max(1, Math.round(rect.height)),
        };
      }
    } catch {
      const sf = screen.getPrimaryDisplay().scaleFactor || 1;
      dipX = Math.round(physX / sf);
      dipY = Math.round(physY / sf);
      if (physBox) {
        dipBox = {
          left: Math.round(physBox.left / sf),
          top: Math.round(physBox.top / sf),
          width: Math.max(1, Math.round(physBox.width / sf)),
          height: Math.max(1, Math.round(physBox.height / sf)),
        };
      }
    }
  }

  return { x: dipX, y: dipY, box: dipBox };
}

function toOverlayLocalCoords(dipX, dipY, dipBox) {
  const ox = overlayOrigin.x || 0;
  const oy = overlayOrigin.y || 0;
  return {
    x: Math.round(dipX - ox),
    y: Math.round(dipY - oy),
    box: dipBox
      ? {
          left: Math.round(dipBox.left - ox),
          top: Math.round(dipBox.top - oy),
          width: Math.max(1, Math.round(dipBox.width)),
          height: Math.max(1, Math.round(dipBox.height)),
        }
      : undefined,
  };
}

function ensureOverlayWindow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    return overlayWindow;
  }
  const bounds = syncOverlayBounds();
  overlayReady = false;
  overlayWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    transparent: true,
    frame: false,
    hasShadow: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    webPreferences: {
      preload: path.join(__dirname, 'overlayPreload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  overlayWindow.setAlwaysOnTop(true, 'screen-saver');
  overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  overlayWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });
  overlayWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  overlayWindow.webContents.on('render-process-gone', (_event, details) => {
    console.warn(
      `[Echoform Desktop] Overlay renderer gone (reason=${details?.reason || 'unknown'}); recreating on next event.`
    );
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.destroy();
    }
    overlayWindow = null;
    overlayReady = false;
  });
  overlayWindow.webContents.once('did-finish-load', () => {
    overlayReady = true;
  });
  overlayWindow.on('closed', () => {
    overlayWindow = null;
    overlayReady = false;
  });
  void overlayWindow.loadFile(path.join(__dirname, 'overlay.html'));
  return overlayWindow;
}

async function emitOverlayEvent(payload) {
  try {
    const win = ensureOverlayWindow();
    if (!overlayReady) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 750);
        win.webContents.once('did-finish-load', () => {
          clearTimeout(timer);
          overlayReady = true;
          resolve();
        });
      });
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send('echoform:overlay-event', {
        ...payload,
        stopHotkey: emergencyStopAccelerator || 'Ctrl+Shift+X',
      });
    }
  } catch {
    // Non-blocking overlay rendering failure
  }
}

async function runTwinCursorDesktopDemo() {
  ensureOverlayWindow();
  const { bounds } = screen.getPrimaryDisplay();
  const w = bounds.width || 1280;
  const h = bounds.height || 720;
  const agents = [
    { cursorId: 'demo-fc', label: '[FC] Credit Sentinel', color: '#D9381E', offsetX: 0.24, offsetY: 0.30 },
    { cursorId: 'demo-wr', label: '[WR] Wire Sentinel', color: '#1D6F52', offsetX: 0.56, offsetY: 0.38 },
    { cursorId: 'demo-sw', label: '[SW] SWIFT MCP', color: '#2C4A6E', offsetX: 0.38, offsetY: 0.62 },
  ];
  const waypoints = [
    { dx: 0.0, dy: 0.0, note: 'Inspecting window' },
    { dx: 0.14, dy: -0.06, note: 'Checking field' },
    { dx: 0.08, dy: 0.12, note: 'Validating value' },
    { dx: -0.08, dy: 0.09, note: 'Cross-app sync' },
    { dx: 0.12, dy: 0.02, note: 'UIA Invoke' },
    { dx: -0.04, dy: -0.08, note: 'Complete' },
  ];

  for (let i = 0; i < waypoints.length; i += 1) {
    const wp = waypoints[i];
    for (const ag of agents) {
      const screenX = Math.round(bounds.x + w * Math.min(0.86, Math.max(0.12, ag.offsetX + wp.dx)));
      const screenY = Math.round(bounds.y + h * Math.min(0.84, Math.max(0.14, ag.offsetY + wp.dy)));
      const local = toOverlayLocalCoords(screenX, screenY, {
        left: screenX - 68,
        top: screenY - 22,
        width: 136,
        height: 44,
      });
      await emitOverlayEvent({
        type: i === 4 ? 'click' : overlayMode === 'guide' ? 'guide' : 'move',
        cursorId: ag.cursorId,
        label: ag.label,
        color: ag.color,
        mode: overlayMode,
        speed: overlayActionSpeed,
        x: local.x,
        y: local.y,
        box: local.box,
        callout: overlayMode === 'guide' || i === 4 ? `${ag.label}: ${wp.note}` : undefined,
      });
    }
    await sleepMs(Math.max(420, speedDelayMs(overlayActionSpeed) + 260));
  }
  await sleepMs(900);
  await emitOverlayEvent({ type: 'clear' });
  return { ok: true, cursors: agents.length, physicalMouseMoved: false };
}

async function executeWin32DesktopAction(job, rpaSpec) {
  if (emergencyStopActive) {
    return {
      blocked: true,
      emergencyStop: true,
      mode: 'twin_cursor_uia',
      physicalMouseMoved: false,
      error: 'emergency_stop',
      reason: 'Emergency stop active — OS input aborted.',
    };
  }

  const targetApp = String(rpaSpec.appName || job.targetApp || 'Desktop Application');
  const targetWin = String(rpaSpec.windowTitle || '');
  const blockedSpec = matchSensitiveBlocklist(targetApp, targetWin);
  if (blockedSpec) {
    return {
      blocked: true,
      mode: 'twin_cursor_uia',
      physicalMouseMoved: false,
      reason: `Sensitive window blocklist matched "${blockedSpec}" — OS input aborted.`,
    };
  }

  const rawHotkey = String(rpaSpec.hotkey || '').trim();
  const translatedSendKeys = translateHotkeyToSendKeys(rawHotkey);
  if (rawHotkey && !translatedSendKeys) {
    return {
      blocked: true,
      mode: 'twin_cursor_uia',
      physicalMouseMoved: false,
      reason: `Hotkey "${rawHotkey}" is blocked by Echoform desktop safety policy — OS input aborted.`,
    };
  }

  const activeNow = await getActiveWindowInfo();
  if (activeNow && activeNow.isSensitiveWindow) {
    return {
      blocked: true,
      mode: 'twin_cursor_uia',
      physicalMouseMoved: false,
      reason: `Active window matched sensitive blocklist "${activeNow.matchedBlocklistRule || activeNow.appName}" — OS input aborted.`,
    };
  }

  // Phase A: Locate target HWND & UIA control BoundingRectangle WITHOUT moving the user's real mouse.
  const locateScript = PS_UTF8_PREAMBLE + `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class EchoformLocate {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int awareness);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static void EnableDpiAwareness() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return; } catch {}
    try { if (SetProcessDpiAwareness(2) == 0) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }
}
"@
[EchoformLocate]::EnableDpiAwareness()

$targetApp = [string]($env:ECHOFORM_TARGET_APP)
$targetProc = [string]($env:ECHOFORM_TARGET_PROC)
$targetWin = [string]($env:ECHOFORM_TARGET_WIN)
$targetEl = [string]($env:ECHOFORM_TARGET_EL)

$procToken = ($targetProc -replace '\\.exe$', '').Trim()
$winFull = $targetWin.Trim()
$appFull = $targetApp.Trim()

$escProc = if ($procToken) { [System.Management.Automation.WildcardPattern]::Escape($procToken) } else { '' }
$escWin = if ($winFull) { [System.Management.Automation.WildcardPattern]::Escape($winFull) } else { '' }
$escApp = if ($appFull) { [System.Management.Automation.WildcardPattern]::Escape($appFull) } else { '' }

$candidates = @(Get-Process | Where-Object {
  $_.MainWindowHandle -ne 0 -and
  $_.MainWindowTitle -notlike 'Echoform Capture*' -and
  $_.MainWindowTitle -notlike 'Echoform Workforce*'
})

$matches = @()
if ($procToken) {
  $matches = @($candidates | Where-Object { $_.ProcessName -ieq $procToken })
  if ($matches.Count -eq 0) {
    $matches = @($candidates | Where-Object { $_.ProcessName -like "*$escProc*" })
  }
  if ($matches.Count -gt 1 -and $winFull) {
    $narrowed = @($matches | Where-Object { $_.MainWindowTitle -like "*$escWin*" })
    if ($narrowed.Count -gt 0) { $matches = $narrowed }
  }
}
if ($matches.Count -eq 0 -and $winFull) {
  $matches = @($candidates | Where-Object { $_.MainWindowTitle -like "*$escWin*" })
}
if ($matches.Count -eq 0 -and $appFull -and $appFull -ine 'Desktop Application') {
  $matches = @($candidates | Where-Object { $_.ProcessName -ieq $appFull })
  if ($matches.Count -eq 0) {
    $matches = @($candidates | Where-Object { $_.MainWindowTitle -like "*$escApp*" -or $_.ProcessName -like "*$escApp*" })
  }
}

if ($matches.Count -eq 0) {
  @{ found = $false; reason = "No running window matched $targetApp" } | ConvertTo-Json -Compress
  exit 0
}

$distinctProcs = @($matches | Select-Object -ExpandProperty ProcessName -Unique)
if ($distinctProcs.Count -gt 1) {
  @{
    found = $false
    ambiguous = $true
    reason = ("Ambiguous target '{0}' matched multiple applications: {1}" -f $targetApp, ($distinctProcs -join ', '))
  } | ConvertTo-Json -Compress
  exit 0
}

$match = $matches[0]
$hwnd = $match.MainWindowHandle
$rect = New-Object EchoformLocate+RECT
[void][EchoformLocate]::GetWindowRect($hwnd, [ref]$rect)
$boxLeft = $rect.Left
$boxTop = $rect.Top
$boxWidth = [Math]::Max(80, $rect.Right - $rect.Left)
$boxHeight = [Math]::Max(40, $rect.Bottom - $rect.Top)
$tx = [int](($rect.Left + $rect.Right) / 2)
$ty = [int](($rect.Top + $rect.Bottom) / 2)
$uiaMatched = $false
$hasUiaRect = $false

if ($targetEl) {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($root) {
      $nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $targetEl)
      $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $nameCond)
      if (-not $el) {
        $idCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $targetEl)
        $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $idCond)
      }
      if ($el) {
        $uiaMatched = $true
        $b = $el.Current.BoundingRectangle
        if (-not [double]::IsInfinity($b.Width) -and -not [double]::IsNaN($b.Width) -and $b.Width -gt 0 -and $b.Height -gt 0) {
          $hasUiaRect = $true
          $boxLeft = [int]$b.Left
          $boxTop = [int]$b.Top
          $boxWidth = [int]$b.Width
          $boxHeight = [int]$b.Height
          $tx = [int]($b.Left + ($b.Width / 2))
          $ty = [int]($b.Top + ($b.Height / 2))
        }
      }
    }
  } catch {
    $uiaMatched = $false
    $hasUiaRect = $false
  }
}

@{
  found = $true
  hwnd = [int64]$hwnd
  processName = [string]$match.ProcessName
  windowTitle = [string]$match.MainWindowTitle
  uiaMatched = $uiaMatched
  hasUiaRect = $hasUiaRect
  tx = $tx
  ty = $ty
  boxLeft = $boxLeft
  boxTop = $boxTop
  boxWidth = $boxWidth
  boxHeight = $boxHeight
} | ConvertTo-Json -Compress
`;

  const shouldType =
    rpaSpec.shouldType === true ||
    rpaSpec.action === 'type' ||
    rpaSpec.action === 'copy_paste';
  const rawValueToType = shouldType
    ? String(rpaSpec.inputValue ?? rpaSpec.lookupValue ?? '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/[\x00-\x1F\x7F]/g, '')
    : '';

  const envPayload = {
    ECHOFORM_TARGET_APP: targetApp,
    ECHOFORM_TARGET_PROC: String(rpaSpec.processName || ''),
    ECHOFORM_TARGET_WIN: targetWin,
    ECHOFORM_TARGET_EL: String(rpaSpec.targetElement || ''),
    ECHOFORM_HOTKEY: rawHotkey,
    ECHOFORM_SENDKEYS: translatedSendKeys,
    ECHOFORM_VALUE: rawValueToType,
  };

  let located;
  try {
    const rawLocate = await execPowerShellWithEnv(
      locateScript,
      envPayload,
      PS_ACTION_TIMEOUT_MS
    );
    located = JSON.parse(rawLocate);
  } catch (err) {
    if (emergencyStopActive || err?.code === 'EMERGENCY_STOP') {
      return {
        blocked: true,
        emergencyStop: true,
        mode: 'twin_cursor_uia',
        windowFocused: false,
        physicalMouseMoved: false,
        error: 'emergency_stop',
        reason: 'Emergency stop triggered while locating target window.',
      };
    }
    return {
      failed: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (emergencyStopActive) {
    return {
      blocked: true,
      emergencyStop: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      error: 'emergency_stop',
      reason: 'Emergency stop triggered before actuation.',
    };
  }

  if (!located || !located.found) {
    return {
      failed: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      invokedVia: 'none',
      reason: (located && located.reason) || `No running window matched ${targetApp}`,
    };
  }

  // Re-check the Privacy Guard sensitive blocklist against the ACTUAL matched window
  const blockedLocated = matchSensitiveBlocklist(
    located.processName,
    located.windowTitle
  );
  if (blockedLocated) {
    return {
      blocked: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      processName: located.processName,
      reason: `Matched window "${located.processName} — ${located.windowTitle || ''}" matched sensitive blocklist "${blockedLocated}" — OS input aborted.`,
    };
  }

  // Convert DPI-aware physical pixel coords to Electron DIPs, then to overlay-local coords
  ensureOverlayWindow();
  const dipCoords = physicalToDipCoords(located.tx, located.ty, {
    left: located.boxLeft,
    top: located.boxTop,
    width: located.boxWidth,
    height: located.boxHeight,
  });
  const overlayCoords = toOverlayLocalCoords(
    dipCoords.x,
    dipCoords.y,
    dipCoords.box
  );

  const cursorId = job.agentId || 'echoform-ai';
  const cursorLabel = `[AI] ${targetApp}`;
  const cursorColor = overlayMode === 'guide' ? '#B4690E' : '#D9381E';
  const guideNote = rawHotkey
    ? `Pointing: ${rpaSpec.targetElement || rpaSpec.action || targetApp} · press ${rawHotkey}`
    : `Pointing: ${rpaSpec.targetElement || rpaSpec.action || targetApp}`;

  // Glide the independent Second AI Cursor on the click-through overlay (physical mouse untouched!)
  await emitOverlayEvent({
    type: overlayMode === 'guide' ? 'guide' : 'move',
    cursorId,
    label: cursorLabel,
    color: cursorColor,
    mode: overlayMode,
    speed: overlayActionSpeed,
    x: overlayCoords.x,
    y: overlayCoords.y,
    box: overlayCoords.box,
    callout: overlayMode === 'guide' ? guideNote : undefined,
  });
  await sleepMs(speedDelayMs(overlayActionSpeed));

  if (emergencyStopActive) {
    return {
      blocked: true,
      emergencyStop: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      error: 'emergency_stop',
      reason: 'Emergency stop triggered before actuation.',
    };
  }

  // Skydive Guide / Point mode: highlight and teach without clicking!
  if (overlayMode === 'guide') {
    await sleepMs(2200);
    return {
      mode: 'skydive_guide_overlay',
      windowFocused: false,
      physicalMouseMoved: false,
      processName: located.processName,
      uiaMatched: Boolean(located.uiaMatched),
      cursorTo: [dipCoords.x, dipCoords.y],
      invokedVia: 'guide_callout_only',
    };
  }

  // Never blind-click the window center when UIA failed to match the target element
  // and there is no safe hotkey to send.
  if (!located.uiaMatched && !translatedSendKeys) {
    return {
      failed: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      processName: located.processName,
      uiaMatched: false,
      invokedVia: 'none',
      reason: `UIA control "${rpaSpec.targetElement || '(unspecified)'}" not found in ${located.processName}; aborted instead of blind window-center click.`,
    };
  }

  // Phase B: Act via Background UIA FIRST (0 physical mouse steal), else <40ms TwinCursor micro-slice save/restore
  await emitOverlayEvent({
    type: 'click',
    cursorId,
    label: cursorLabel,
    color: cursorColor,
    mode: 'act',
    speed: overlayActionSpeed,
    x: overlayCoords.x,
    y: overlayCoords.y,
    box: overlayCoords.box,
  });

  const actScript = PS_UTF8_PREAMBLE + `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue
Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Threading;
public class EchoformAct {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int awareness);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static void EnableDpiAwareness() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return; } catch {}
    try { if (SetProcessDpiAwareness(2) == 0) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }
  public static bool IsWindowActiveOrOwned(IntPtr target) {
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return false;
    if (fg == target) return true;
    if (GetAncestor(fg, 2) == target) return true;
    if (GetAncestor(fg, 3) == target) return true;
    return false;
  }
  public static bool TryFocusWindow(IntPtr target) {
    if (!IsWindow(target)) return false;
    if (IsIconic(target)) ShowWindow(target, 9);
    if (IsWindowActiveOrOwned(target)) return true;
    SetForegroundWindow(target);
    if (IsWindowActiveOrOwned(target)) return true;
    IntPtr fg = GetForegroundWindow();
    uint curTid = GetCurrentThreadId();
    uint dummy;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
    uint targetTid = GetWindowThreadProcessId(target, out dummy);
    bool attachedFg = false;
    bool attachedTarget = false;
    try {
      if (fgTid != 0 && fgTid != curTid) attachedFg = AttachThreadInput(curTid, fgTid, true);
      if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) attachedTarget = AttachThreadInput(curTid, targetTid, true);
      BringWindowToTop(target);
      SetForegroundWindow(target);
    } finally {
      if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
      if (attachedFg) AttachThreadInput(curTid, fgTid, false);
    }
    for (int i = 0; i < 6; i++) {
      if (IsWindowActiveOrOwned(target)) return true;
      Thread.Sleep(25);
    }
    return IsWindowActiveOrOwned(target);
  }
}
"@
[EchoformAct]::EnableDpiAwareness()

$hwnd = [IntPtr][int64]($env:ECHOFORM_TARGET_HWND)
$tx = [int]($env:ECHOFORM_TX)
$ty = [int]($env:ECHOFORM_TY)
$targetEl = [string]($env:ECHOFORM_TARGET_EL)
$hotkey = [string]($env:ECHOFORM_HOTKEY)
$sendKeysRaw = [string]($env:ECHOFORM_SENDKEYS)
$lookupVal = [string]($env:ECHOFORM_VALUE)
$hasUiaRect = ($env:ECHOFORM_HAS_UIA_RECT -eq '1')

$invokedVia = 'none'
$physicalMouseMoved = $false
$windowFocused = $false
$keysSent = ''
$uiaDone = $false
$failed = $false
$failReason = ''

# Tier 1: Background UIA patterns (Invoke / Value / Toggle / SelectionItem) — ZERO physical mouse hijack!
if ($targetEl) {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($root) {
      $nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $targetEl)
      $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $nameCond)
      if (-not $el) {
        $idCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $targetEl)
        $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $idCond)
      }
      if ($el) {
        if ($lookupVal) {
          $valPat = $null
          if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPat)) {
            $valPat.SetValue($lookupVal)
            $invokedVia = 'uia_value_pattern_background'
            $uiaDone = $true
          }
        }
        $invPat = $null
        if (-not $uiaDone -and $el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invPat)) {
          $invPat.Invoke()
          $invokedVia = 'uia_invoke_pattern_background'
          $uiaDone = $true
        }
        $togPat = $null
        if (-not $uiaDone -and $el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$togPat)) {
          $togPat.Toggle()
          $invokedVia = 'uia_toggle_pattern_background'
          $uiaDone = $true
        }
        $selPat = $null
        if (-not $uiaDone -and $el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selPat)) {
          $selPat.Select()
          $invokedVia = 'uia_selection_pattern_background'
          $uiaDone = $true
        }
      }
    }
  } catch {
    $uiaDone = $false
  }
}

# Tier 2: TwinCursor <40ms micro-slice borrow & immediate restore (waits for human mouse idle gap first)
if (-not $uiaDone -or $sendKeysRaw) {
  if (-not $uiaDone -and -not $hasUiaRect -and -not $sendKeysRaw) {
    $failed = $true
    $failReason = "UIA control '$targetEl' has no clickable bounding rectangle; aborted instead of blind center click."
  } else {
    $p1 = New-Object EchoformAct+POINT
    $p2 = New-Object EchoformAct+POINT
    $waited = 0
    while ($waited -lt 1200) {
      [void][EchoformAct]::GetCursorPos([ref]$p1)
      Start-Sleep -Milliseconds 120
      [void][EchoformAct]::GetCursorPos([ref]$p2)
      if ($p1.X -eq $p2.X -and $p1.Y -eq $p2.Y) { break }
      $waited += 120
    }

    $origCursor = New-Object EchoformAct+POINT
    [void][EchoformAct]::GetCursorPos([ref]$origCursor)
    $origFg = [EchoformAct]::GetForegroundWindow()

    try {
      $windowFocused = [EchoformAct]::TryFocusWindow($hwnd)
      if (-not $windowFocused) {
        $failed = $true
        $failReason = 'Failed to bring target window to foreground (Windows foreground lock or elevated UIPI target); OS input aborted.'
      } else {
        if (-not $uiaDone -and $hasUiaRect) {
          [void][EchoformAct]::SetCursorPos($tx, $ty)
          [EchoformAct]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
          Start-Sleep -Milliseconds 15
          [EchoformAct]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
          $invokedVia = 'twin_cursor_micro_slice_restore'
          $physicalMouseMoved = $true
        }

        if ($sendKeysRaw) {
          $codes = $sendKeysRaw.Split([string[]]@('|||'), [System.StringSplitOptions]::RemoveEmptyEntries)
          $sentAny = $false
          foreach ($code in $codes) {
            if (-not [EchoformAct]::IsWindowActiveOrOwned($hwnd)) {
              $failed = $true
              $failReason = 'Target window lost foreground focus before SendKeys completed; remaining keys aborted.'
              break
            }
            [System.Windows.Forms.SendKeys]::SendWait($code)
            $sentAny = $true
            Start-Sleep -Milliseconds 40
          }
          if ($sentAny) {
            $keysSent = $hotkey.Trim()
            if ($invokedVia -eq 'none') {
              $invokedVia = 'sendkeys_hotkey'
            }
          }
        }

        if (-not $failed -and -not $uiaDone -and $hasUiaRect -and $lookupVal) {
          if (-not [EchoformAct]::IsWindowActiveOrOwned($hwnd)) {
            $failed = $true
            $failReason = 'Target window lost foreground focus before typing value; input aborted.'
          } else {
            $escaped = ($lookupVal -replace '([+^%~(){}\\[\\]])', '{$1}')
            [System.Windows.Forms.SendKeys]::SendWait($escaped)
            $keysSent = if ($keysSent) { "$keysSent + value" } else { 'typed_value' }
          }
        }
      }
    } finally {
      # Always restore the human's real pointer and active foreground window, even on error
      if ($physicalMouseMoved) {
        [void][EchoformAct]::SetCursorPos($origCursor.X, $origCursor.Y)
      }
      if ($windowFocused -and $origFg -ne [IntPtr]::Zero -and $origFg -ne $hwnd) {
        [void][EchoformAct]::SetForegroundWindow($origFg)
      }
    }
  }
}

@{
  mode = 'twin_cursor_uia'
  failed = $failed
  reason = $failReason
  windowFocused = $windowFocused
  physicalMouseMoved = $physicalMouseMoved
  invokedVia = $invokedVia
  keysSent = $keysSent
} | ConvertTo-Json -Compress
`;

  let rawAct;
  try {
    rawAct = await execPowerShellWithEnv(
      actScript,
      {
        ...envPayload,
        ECHOFORM_TARGET_HWND: String(located.hwnd),
        ECHOFORM_TX: String(located.tx),
        ECHOFORM_TY: String(located.ty),
        ECHOFORM_HAS_UIA_RECT: located.hasUiaRect ? '1' : '0',
      },
      PS_ACTION_TIMEOUT_MS
    );
  } catch (err) {
    if (emergencyStopActive || err?.code === 'EMERGENCY_STOP') {
      return {
        blocked: true,
        emergencyStop: true,
        mode: 'twin_cursor_uia',
        windowFocused: false,
        physicalMouseMoved: false,
        error: 'emergency_stop',
        reason: 'Emergency stop terminated active desktop action.',
      };
    }
    throw err;
  }

  try {
    const actRes = JSON.parse(rawAct);
    return {
      ...actRes,
      processName: located.processName,
      uiaMatched: Boolean(located.uiaMatched),
      cursorTo: [dipCoords.x, dipCoords.y],
    };
  } catch {
    return {
      failed: true,
      mode: 'twin_cursor_uia',
      rawOutput: rawAct,
      reason: 'Unexpected non-JSON output from Win32 action script.',
    };
  }
}

async function postWorkerJobResult(jobId, status, output) {
  const url = `${PROD_URL}/api/worker/jobs/${encodeURIComponent(jobId)}/result`;
  const payload = {
    status,
    workerId: WORKER_ID,
    output,
  };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await httpJsonRequest(url, 'POST', payload);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return true;
      }
      console.warn(
        `[Echoform Worker] Failed to post result for job ${jobId} (attempt ${attempt}, status=${res.statusCode}).`
      );
    } catch (err) {
      console.warn(
        `[Echoform Worker] Error posting result for job ${jobId} (attempt ${attempt}):`,
        err instanceof Error ? err.message : String(err)
      );
    }
    if (attempt < 2) {
      await sleepMs(500);
    }
  }
  return false;
}

async function pollDesktopWorkerJobsOnce() {
  if (workerPollInFlight || emergencyStopActive) return;
  workerPollInFlight = true;
  try {
    const listRes = await httpJsonRequest(
      `${PROD_URL}/api/worker/jobs?status=queued`,
      'GET'
    );
    if (listRes.statusCode === 401 || listRes.statusCode === 403) {
      if (!workerAuthWarned) {
        workerAuthWarned = true;
        console.warn(
          `[Echoform Worker] Poll returned ${listRes.statusCode} (unauthenticated). Sign in to the Echoform Workforce window so this desktop worker can claim jobs.`
        );
      }
      return;
    }
    if (listRes.statusCode < 200 || listRes.statusCode >= 300) {
      return;
    }
    workerAuthWarned = false;

    const jobs = Array.isArray(listRes.data) ? listRes.data : [];
    for (const job of jobs) {
      if (emergencyStopActive) break;
      if (!job || !job.id) continue;

      const rpaSpec = parseRpaSpec(job.actionScript);
      const executionMode = rpaSpec.executionMode === 'live' ? 'live' : 'dry_run';

      // Do not claim live desktop jobs when live execution is disabled (or on non-Windows),
      // so they stay queued for a live-enabled Windows worker instead of falsely completing.
      if (executionMode === 'live' && (!liveDesktopExecution || process.platform !== 'win32')) {
        if (!skippedLiveJobIds.has(job.id)) {
          skippedLiveJobIds.add(job.id);
          const why =
            process.platform !== 'win32'
              ? `platform=${process.platform} (requires win32)`
              : 'liveDesktopExecution=false (launch with --live-exec or enable Live Execution)';
          console.log(
            `[Echoform Worker] Leaving live job ${job.id} unclaimed (${why}).`
          );
        }
        continue;
      }

      const claimRes = await httpJsonRequest(
        `${PROD_URL}/api/worker/jobs/${encodeURIComponent(job.id)}/claim`,
        'POST',
        { workerId: WORKER_ID }
      );
      if (claimRes.statusCode === 401 || claimRes.statusCode === 403) {
        if (!workerAuthWarned) {
          workerAuthWarned = true;
          console.warn(
            `[Echoform Worker] Claim returned ${claimRes.statusCode} (unauthenticated). Sign in to the Echoform Workforce window.`
          );
        }
        return;
      }
      if (claimRes.statusCode === 409) {
        console.log(
          `[Echoform Worker] Job ${job.id} already claimed by another worker (409); skipping.`
        );
        continue;
      }
      if (claimRes.statusCode < 200 || claimRes.statusCode >= 300) {
        continue;
      }

      const targetApp = job.targetApp || rpaSpec.appName || 'Desktop Application';
      const actionPreview = rpaSpec.action
        ? String(rpaSpec.action).slice(0, 120)
        : job.actionScript
          ? String(job.actionScript).slice(0, 120)
          : 'uia.execute';
      console.log(
        `[Echoform Worker] Claimed job ${job.id} (${executionMode}, ${targetApp}: ${actionPreview})`
      );

      let finalStatus = 'completed';
      let resultOutput = JSON.stringify({
        workerId: WORKER_ID,
        simulated: true,
        mode: 'dry_run_simulated',
        executionMode,
        targetApp,
        action: actionPreview,
        timestamp: new Date().toISOString(),
        note: 'Simulated dry-run acknowledgment (no OS input performed).',
      });

      if (process.platform === 'win32' && liveDesktopExecution && executionMode === 'live') {
        try {
          const execRes = await executeWin32DesktopAction(job, rpaSpec);
          if (
            emergencyStopActive ||
            (execRes &&
              (execRes.emergencyStop ||
                execRes.blocked ||
                execRes.failed ||
                execRes.error))
          ) {
            finalStatus = 'failed';
          }
          resultOutput = JSON.stringify({
            workerId: WORKER_ID,
            simulated: false,
            targetApp,
            action: actionPreview,
            timestamp: new Date().toISOString(),
            ...execRes,
            ...(emergencyStopActive && !execRes?.error
              ? { error: 'emergency_stop' }
              : {}),
          });
        } catch (err) {
          finalStatus = 'failed';
          const isStop = emergencyStopActive || err?.code === 'EMERGENCY_STOP';
          resultOutput = JSON.stringify({
            workerId: WORKER_ID,
            simulated: false,
            mode: 'win32_live_uia',
            targetApp,
            action: actionPreview,
            timestamp: new Date().toISOString(),
            error: isStop
              ? 'emergency_stop'
              : err instanceof Error
                ? err.message
                : String(err),
          });
        }
      } else if (process.env.ECHOFORM_DESKTOP_WORKER_LIVE === '1') {
        const liveWindow = await getActiveWindowInfo();
        resultOutput = JSON.stringify({
          workerId: WORKER_ID,
          simulated: true,
          mode: 'live_telemetry',
          executionMode,
          targetApp,
          action: actionPreview,
          timestamp: new Date().toISOString(),
          activeWindow: liveWindow,
        });
      }

      await postWorkerJobResult(job.id, finalStatus, resultOutput);
    }
  } catch {
    // Non-blocking: backend may still be starting or offline
  } finally {
    workerPollInFlight = false;
  }
}

function startDesktopWorkerPoller() {
  if (!WORKER_MODE || workerPollTimer !== null || emergencyStopActive) return;
  console.log(
    `[Echoform Worker] Starting background desktop worker poller (${WORKER_ID}) every ${WORKER_POLL_MS}ms (liveDesktopExecution=${liveDesktopExecution})`
  );
  void pollDesktopWorkerJobsOnce();
  workerPollTimer = setInterval(() => {
    void pollDesktopWorkerJobsOnce();
  }, WORKER_POLL_MS);
}

function stopDesktopWorkerPoller() {
  if (workerPollTimer !== null) {
    clearInterval(workerPollTimer);
    workerPollTimer = null;
  }
}

function triggerEmergencyStop() {
  emergencyStopActive = true;
  liveDesktopExecution = false;
  killActivePowerShellChildren();
  stopDesktopWorkerPoller();
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send('echoform:overlay-event', { type: 'clear' });
  }
  console.warn(
    `[Echoform Worker] EMERGENCY STOP triggered (${emergencyStopAccelerator || 'Ctrl+Shift+X'}) — liveDesktopExecution disabled, active PowerShell actions terminated, and worker poller paused.`
  );
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('echoform:shortcut', {
      action: 'emergency-stop-worker',
    });
  }
}

function assertAllowedIpcSender(event) {
  const frameUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
  if (!isAllowedEchoformUrl(frameUrl)) {
    throw new Error(
      `Blocked IPC call from untrusted origin: ${frameUrl || '<empty>'}`
    );
  }
}

function registerIpcHandlers() {
  const getSourcesHandler = async (event) => {
    assertAllowedIpcSender(event);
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

  const getActiveWindowHandler = async (event) => {
    assertAllowedIpcSender(event);
    return getActiveWindowInfo();
  };

  const toggleMiniModeHandler = (event, enable) => {
    assertAllowedIpcSender(event);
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

  const setBlocklistHandler = (event, patterns) => {
    assertAllowedIpcSender(event);
    if (Array.isArray(patterns)) {
      sensitiveWindowBlocklist = sanitizeBlocklist(patterns);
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

  ipcMain.handle('echoform:get-worker-config', (event) => {
    assertAllowedIpcSender(event);
    return {
      workerMode: WORKER_MODE,
      workerId: WORKER_ID,
      liveDesktopExecution,
      emergencyStopActive,
      overlayMode,
      overlayActionSpeed,
      platform: process.platform,
      emergencyStopHotkey: emergencyStopAccelerator || 'UNAVAILABLE',
    };
  });

  ipcMain.handle('echoform:set-live-execution', (event, enabled) => {
    assertAllowedIpcSender(event);
    const next = Boolean(enabled);
    liveDesktopExecution = next;
    if (next) {
      emergencyStopActive = false;
      skippedLiveJobIds.clear();
      startDesktopWorkerPoller();
    }
    console.log(
      `[Echoform Worker] Live desktop Win32/UIA execution set to ${liveDesktopExecution}`
    );
    return { ok: true, liveDesktopExecution };
  });

  ipcMain.handle('echoform:set-overlay-config', (event, cfg) => {
    assertAllowedIpcSender(event);
    if (cfg && typeof cfg === 'object') {
      if (cfg.overlayMode === 'act' || cfg.overlayMode === 'guide') {
        overlayMode = cfg.overlayMode;
      }
      if (
        cfg.overlayActionSpeed === 'deliberate' ||
        cfg.overlayActionSpeed === 'balanced' ||
        cfg.overlayActionSpeed === 'fast'
      ) {
        overlayActionSpeed = cfg.overlayActionSpeed;
      }
    }
    return { ok: true, overlayMode, overlayActionSpeed };
  });

  ipcMain.handle('echoform:run-twin-cursor-demo', async (event) => {
    assertAllowedIpcSender(event);
    return runTwinCursorDesktopDemo();
  });
}

function formatAcceleratorForDisplay(accel) {
  return accel.replace(
    /CommandOrControl/g,
    process.platform === 'darwin' ? 'Cmd' : 'Ctrl'
  );
}

function registerFirstAvailableShortcut(accelerators, handler, label) {
  for (const accel of accelerators) {
    try {
      const ok = globalShortcut.register(accel, handler);
      if (ok) {
        console.log(`[Echoform Desktop] Registered global shortcut ${accel} (${label}).`);
        return accel;
      }
      console.warn(
        `[Echoform Desktop] Global shortcut ${accel} (${label}) is already in use by another app.`
      );
    } catch (err) {
      console.warn(
        `[Echoform Desktop] Failed to register global shortcut ${accel} (${label}):`,
        err
      );
    }
  }
  console.error(
    `[Echoform Desktop] Could not register any global shortcut for ${label} (tried: ${accelerators.join(', ')}).`
  );
  return null;
}

function registerGlobalShortcuts() {
  // Scope capture hotkeys to Capture mode and kill-switch to Worker mode so
  // running desktop:capture and desktop:workforce:live together never collides.
  if (APP_MODE === 'capture') {
    registerFirstAvailableShortcut(
      ['CommandOrControl+Shift+R', 'CommandOrControl+Alt+Shift+R'],
      async () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const activeWindow = await getActiveWindowInfo();
        const payload = {
          action: 'toggle-recording',
          activeWindow,
        };
        mainWindow.webContents.send('echoform:shortcut', payload);
      },
      'toggle-recording'
    );

    registerFirstAvailableShortcut(
      ['CommandOrControl+Shift+M', 'CommandOrControl+Alt+Shift+M'],
      async () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const activeWindow = await getActiveWindowInfo();
        const payload = {
          action: 'mark-step',
          activeWindow,
        };
        mainWindow.webContents.send('echoform:shortcut', payload);
      },
      'mark-step'
    );
  }

  if (WORKER_MODE) {
    // Emergency kill-switch: immediately disables live OS execution, kills in-flight PowerShell, and clears AI cursors
    const registered = registerFirstAvailableShortcut(
      ['CommandOrControl+Shift+X', 'CommandOrControl+Alt+Shift+X'],
      triggerEmergencyStop,
      'emergency-stop-worker'
    );
    emergencyStopAccelerator = registered
      ? formatAcceleratorForDisplay(registered)
      : null;

    if (!emergencyStopAccelerator && liveDesktopExecution) {
      dialog.showErrorBox(
        'Echoform kill-switch hotkey unavailable',
        'Could not register global Ctrl+Shift+X (or Ctrl+Alt+Shift+X) for the live worker emergency stop because another application owns it. Close the conflicting app or disable Live Execution before running live desktop jobs.'
      );
    }
  }
}

app
  .whenReady()
  .then(async () => {
    registerDisplayAndMediaPermissions();
    registerIpcHandlers();
    screen.on('display-metrics-changed', syncOverlayBounds);
    screen.on('display-added', syncOverlayBounds);
    screen.on('display-removed', syncOverlayBounds);
    await ensureBackendServer();
    createMainWindow();
    registerGlobalShortcuts();
    startDesktopWorkerPoller();

    if (CLI_TWIN_DEMO) {
      setTimeout(() => {
        void runTwinCursorDesktopDemo();
      }, 1200);
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      }
    });
  })
  .catch((err) => {
    console.error('[Echoform Desktop] Fatal startup error:', err);
    try {
      dialog.showErrorBox(
        'Echoform Desktop startup error',
        err instanceof Error ? err.message : String(err)
      );
    } catch {
      // Dialog may be unavailable before ready
    }
    app.quit();
  });

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('before-quit', () => {
  isQuitting = true;
  killActivePowerShellChildren();
  stopDesktopWorkerPoller();
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.destroy();
    overlayWindow = null;
  }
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
